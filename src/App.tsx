import { useEffect, useState } from 'react';
import { useAuth } from './authContext';
import { Login } from './Login';
import logoImg from '/logo.png';
import { FINANCE_API } from './apiConfig';
import { fetchLiveStatuses, buildStatusLookup, type LiveStatusFeed } from './liveStatus';

interface Manager {
  id: number;
  phone_number: string;
  first_name: string;
  last_name: string;
  store: string;
  role: string;
  message: string;
  yesterdays_status: string;
  todays_status: string;
  message_sent: number | string | boolean;
  unsubscribed: number | string | boolean;
  // Set by the nightly Academy roster sync. academy_synced marks a row the
  // sync owns; a hand-added row without an Academy account stays 0.
  wp_user_id?: number | string;
  academy_synced?: number | string;
  // Comma-separated list of fields filled in by hand here. The sync leaves
  // those alone, so a number typed in below survives tomorrow's run.
  manual_fields?: string;
  // Set when somebody leaves the company. The row stays — so the month still
  // reads correctly and a rehire is one click — but the daily job never texts
  // them again and the Academy sync stops re-adding them.
  departed?: number | string | boolean;
  departed_on?: string | null;
  // When this person's tier last moved, and what it moved from. Stamped by the
  // API on the write that changes it. Null until somebody's first real change
  // after this shipped — none of it can be backfilled, because neither
  // Snowflake nor the stored report history keeps a day-level trail.
  status_changed_on?: string | null;
  previous_status?: string;
}

// The fields somebody can fill in here when the Academy account has no answer.
type EditableField = 'first_name' | 'last_name' | 'role' | 'phone_number' | 'store';

const EDITABLE_FIELDS: EditableField[] = ['first_name', 'last_name', 'role', 'phone_number', 'store'];

const STORES = [
  "Arlington Acura", "Arlington Lexus", "Arlington Nissan",
  "FW KIA", "FW Lexus", "FW Nissan / Infiniti", "FW Toyota",
  "Gurnee Hyundai", "Gurnee VW", "Indy Honda", "Indy Hyundai",
  "Kenosha Nissan", "Laf. Honda", "Laf. Hyundai", "Laf. KIA",
  "Laf. Toyota", "Oakbrook Toyota", "Schaumburg Ford",
  "Schaumburg Honda", "Schaumburg KIA"
].sort();

const ROLES = [
  "Advisor", "Appraiser", "BDC Manager", "BDC Team", "Finance Manager", 
  "GSM", "Office", "Parts", "Parts Manager", "Porter", 
  "Sales Manager", "Salesperson", "Service Advisor", "Service Manager", 
  "Technician"
].sort();

const KNOWN_STORES = new Set(STORES.map(s => s.toLowerCase()));

// The spellings each Pulse store answers to. Academy accounts are typed by
// hand, so the same dealership arrives as "Gurnee VW", "GURNEE VOLKSWAGEN",
// "Ft. Wayne Infinity" and so on. Every keyword in a set has to appear for the
// set to match. Mirrors finance_roster_store_map() on the API side.
const STORE_KEYWORDS: Record<string, string[][]> = {
  "Arlington Acura":      [["arlington", "acura"]],
  "Arlington Lexus":      [["arlington", "lexus"]],
  "Arlington Nissan":     [["arlington", "nissan"]],
  "Gurnee Hyundai":       [["gurnee", "hyundai"]],
  "Gurnee VW":            [["gurnee", "vw"]],
  "Kenosha Nissan":       [["kenosha", "nissan"]],
  "Schaumburg Ford":      [["schaumburg", "ford"]],
  "Schaumburg Honda":     [["schaumburg", "honda"]],
  "Schaumburg KIA":       [["schaumburg", "kia"], ["schaumbburg", "kia"]],
  "Oakbrook Toyota":      [["oakbrook", "toyota"]],
  "FW Nissan / Infiniti": [["fort wayne", "nissan"], ["fw", "nissan"],
                           ["fort wayne", "infiniti"], ["fw", "infiniti"]],
  "FW Lexus":             [["fort wayne", "lexus"], ["fw", "lexus"]],
  "FW Toyota":            [["fort wayne", "toyota"], ["fw", "toyota"]],
  "FW KIA":               [["fort wayne", "kia"], ["fw", "kia"]],
  "Indy Honda":           [["indy", "honda"]],
  "Indy Hyundai":         [["indy", "hyundai"]],
  "Laf. Honda":           [["lafayette", "honda"], ["laf.", "honda"]],
  "Laf. Hyundai":         [["lafayette", "hyundai"], ["laf.", "hyundai"]],
  "Laf. Toyota":          [["lafayette", "toyota"], ["laf.", "toyota"]],
  "Laf. KIA":             [["lafayette", "kia"], ["laf.", "kia"]],
};

/**
 * Folds whatever an account has for a store onto the label this dashboard
 * filters on — "GURNEE VOLKSWAGEN" and "Gurnee VW" are one store, so neither
 * spelling should read as a missing store. A value matching nothing is handed
 * back as typed so it stays visible rather than being silently blanked.
 * Mirrors finance_roster_canonical_store() on the API side.
 */
const canonicalStore = (raw: unknown): string => {
  const typed = String(raw ?? '').trim();
  if (!typed) return '';

  const name = typed.toLowerCase()
    .replace(/volkswagen/g, 'vw')
    .replace(/ft\.? wayne/g, 'fort wayne')
    .replace(/infinity/g, 'infiniti');

  for (const [canonical, keywordSets] of Object.entries(STORE_KEYWORDS)) {
    if (keywordSets.some(keywords => keywords.every(keyword => name.includes(keyword)))) {
      return canonical;
    }
  }

  return typed;
};

const hasLeft = (m: Manager): boolean =>
  Number(m.departed) === 1 || m.departed === true || m.departed === '1';

// Same rule finance_roster_normalize_phone() applies on the API side: a number
// that can't be reduced to 10 digits can't be texted, so it counts as missing
// rather than present-but-broken.
const hasUsablePhone = (raw: unknown): boolean => {
  const digits = String(raw ?? '').replace(/\D/g, '');
  return (digits.length > 10 ? digits.slice(-10) : digits).length === 10;
};

/**
 * What a person is still missing before the daily run has everything it needs.
 * Mirrors finance_roster_missing_fields() on the API side, so a row flagged
 * here is the same row the sync reports as incomplete.
 */
const missingFields = (m: Manager): string[] => {
  const missing: string[] = [];
  if (!String(m.first_name || '').trim() || !String(m.last_name || '').trim()) missing.push('Name');
  if (!hasUsablePhone(m.phone_number)) missing.push('Phone');
  const store = canonicalStore(m.store);
  if (!store || !KNOWN_STORES.has(store.toLowerCase())) missing.push('Store');
  if (!String(m.role || '').trim()) missing.push('Role');
  return missing;
};

function App() {  const { userProfile, isLoading: authLoading } = useAuth();

  const [managers, setManagers] = useState<Manager[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [sortConfig, setSortConfig] = useState<{ key: keyof Manager | null, direction: 'ascending' | 'descending' }>({ key: null, direction: 'ascending' });
  
  // Live standings from SnowflakeConnect. Refreshed on load and every ten
  // minutes after, so the status column stops depending on whether the nightly
  // job ran. null means the feed could not be read — the stored statuses are
  // shown instead rather than emptying the column.
  const [live, setLive] = useState<LiveStatusFeed | null>(null);

  const [filterStore, setFilterStore] = useState<string>('All');
  const [filterRole, setFilterRole] = useState<string>('All');
  const [filterSent, setFilterSent] = useState<string>('All');
  const [selectedMessage, setSelectedMessage] = useState<string | null>(null);

  const [newManager, setNewManager] = useState({ 
    first_name: '', last_name: '', phone_number: '', store: STORES[0], role: ROLES[0]
  });

  // Inline correction of an Academy account that came across incomplete.
  const [editing, setEditing] = useState<Manager | null>(null);
  const [editDraft, setEditDraft] = useState<Record<EditableField, string>>({
    first_name: '', last_name: '', role: '', phone_number: '', store: ''
  });
  const [savingEdit, setSavingEdit] = useState<boolean>(false);
  const [editError, setEditError] = useState<string | null>(null);

  // Texts don't go out days 1–9 of each month
  const isStartOfMonth = new Date().getDate() <= 9;

  // Role Checks
  const isAdmin = userProfile?.roles?.some((role: string) => role.toLowerCase() === 'administrator');
  const isSuperUser = userProfile?.roles?.some((role: string) => 
    ['administrator', 'director', 'banyan'].some(allowed => role.toLowerCase().includes(allowed))
  );

  useEffect(() => {
    if (!userProfile) return;

    // Sync unsubscribe status from Twilio, then fetch managers
    fetch(`${FINANCE_API}/sync-unsubscribers`)
      .finally(() => {
        fetch(`${FINANCE_API}/managers`)
          .then((res) => res.json())
          .then((data: Manager[]) => {
            setManagers(Array.isArray(data) ? data : []);
            setLoading(false);
          })
          .catch((err) => {
            console.error("Fetch error:", err);
            setLoading(false);
          });
      });
  }, [userProfile]);

  const handleAddManager = (e: React.FormEvent) => {
    e.preventDefault();
    if (!newManager.first_name || !newManager.last_name || !newManager.phone_number) return;

    const payload = { ...newManager };

    fetch(`${FINANCE_API}/add`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    })
    .then(res => res.json())
    .then(data => {
      if (data.success) {
        setManagers([...managers, {
          ...payload, id: data.id, message: '', yesterdays_status: '—', todays_status: '—', message_sent: 0, unsubscribed: 0
        }]);
        setNewManager({ first_name: '', last_name: '', phone_number: '', store: STORES[0], role: ROLES[0] });
      }
    });
  };

  // Leaving the company is recorded, not deleted. The texting job reads this
  // flag and skips them; the roster sync leaves the row alone even while their
  // Academy account still says Finance Manager. Reinstating is the same call
  // with departed: 0, which is why a rehire needs no re-entry.
  const handleDepartedToggle = (m: Manager) => {
    const leaving = !hasLeft(m);
    const label = `${m.first_name} ${m.last_name}`.trim() || 'this person';
    if (leaving && !window.confirm(
      `Mark ${label} as no longer with the company? They stay on the list for the record, but stop receiving texts.`
    )) return;

    fetch(`${FINANCE_API}/update`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: m.id, departed: leaving ? 1 : 0 }),
    })
      .then(res => res.json())
      .then(data => {
        if (data.success === false) return;
        setManagers(prev => prev.map(x => (
          x.id === m.id ? { ...x, departed: leaving ? 1 : 0 } : x
        )));
      });
  };

  const handleDeleteManager = (id: number) => {
    if (!window.confirm("Are you sure you want to delete this manager?")) return;

    fetch(`${FINANCE_API}/delete/${id}`, { method: 'DELETE' })
    .then(res => res.json())
    .then(data => {
      if (data.success) {
        setManagers(managers.filter(m => m.id !== id));
      }
    });
  };

  const openEditor = (m: Manager) => {
    setEditError(null);
    setEditing(m);
    setEditDraft({
      first_name:   String(m.first_name || ''),
      last_name:    String(m.last_name || ''),
      role:         String(m.role || ''),
      phone_number: String(m.phone_number || ''),
      store:        canonicalStore(m.store),
    });
  };

  // Saves whatever was actually changed. The API records each changed field as
  // hand-entered, so tomorrow's Academy sync will not overwrite it.
  const handleSaveEdit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!editing) return;

    const changed: Partial<Record<EditableField, string>> = {};
    EDITABLE_FIELDS.forEach(field => {
      if (editDraft[field].trim() !== String(editing[field] || '').trim()) {
        changed[field] = editDraft[field].trim();
      }
    });

    if (Object.keys(changed).length === 0) {
      setEditing(null);
      return;
    }

    setSavingEdit(true);
    setEditError(null);

    fetch(`${FINANCE_API}/update`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: editing.id, ...changed })
    })
      .then(res => res.json())
      .then((data: { success?: boolean; error?: string; manager?: Manager }) => {
        if (!data.success) {
          setEditError(data.error || 'Could not save those changes.');
          return;
        }
        // Prefer the row the server wrote — the phone number comes back
        // normalized to the 1XXXXXXXXXX shape the rest of the table uses.
        const saved = data.manager;
        setManagers(prev => prev.map(m => (
          m.id === editing.id ? { ...m, ...(saved ? saved : changed) } : m
        )));
        setEditing(null);
      })
      .catch(() => setEditError('Could not reach the server.'))
      .finally(() => setSavingEdit(false));
  };

  useEffect(() => {
    let cancelled = false;
    const load = () => { fetchLiveStatuses().then(feed => { if (!cancelled) setLive(feed); }); };
    load();
    const timer = setInterval(load, 10 * 60 * 1000);
    return () => { cancelled = true; clearInterval(timer); };
  }, []);

  // The status to show for somebody: today's standing if the feed has one,
  // and the last stored value if it does not — two people on the roster have
  // written no deals this month and so appear nowhere in it.
  const liveFor = buildStatusLookup(live?.rows ?? []);
  const todaysStatus = (m: Manager): string =>
    liveFor(m.first_name, m.last_name)?.status || String(m.todays_status || '');

  const handleSort = (key: keyof Manager) => {
    let direction: 'ascending' | 'descending' = 'ascending';
    if (sortConfig.key === key && sortConfig.direction === 'ascending') {
      direction = 'descending';
    }
    setSortConfig({ key, direction });
  };

  // 1. Establish the base managers this user is ALLOWED to see
  const viewableManagers = managers.filter(m => {
    // GM Store Restriction
    if (!isSuperUser && userProfile?.store) {
      if (canonicalStore(m.store).toLowerCase() !== canonicalStore(userProfile.store).toLowerCase()) {
        return false;
      }
    }
    return true;
  });

  // Everybody who came across from Academy with a hole in their record. These
  // are the people the banner offers to fill in.
  // Somebody who has left is not a gap anybody needs to fill in.
  const incompleteManagers = viewableManagers.filter(m => !hasLeft(m) && missingFields(m).length > 0);

  // 2. Apply the active dropdown filters to the viewable managers
  const filteredManagers = viewableManagers.filter(m => {
    if (filterStore !== 'All' && canonicalStore(m.store) !== filterStore) return false;
    if (filterRole !== 'All' && m.role !== filterRole) return false;
    // Departed people are kept out of the day-to-day list — the roster should
    // read as who is actually here — and are reachable through their own
    // filter for reinstating or checking a past month.
    if (filterSent === 'Departed' && !hasLeft(m)) return false;
    if (filterSent !== 'Departed' && hasLeft(m)) return false;
    if (filterSent === 'Sent' && Number(m.message_sent) !== 1) return false;
    if (filterSent === 'Unsent' && (Number(m.message_sent) === 1 || Number(m.unsubscribed) === 1)) return false;
    if (filterSent === 'Unsubscribed' && Number(m.unsubscribed) !== 1) return false;
    if (filterSent === 'NeedsPhone' && String(m.phone_number || '').trim() !== '') return false;
    if (filterSent === 'NeedsInfo' && missingFields(m).length === 0) return false;
    if (filterSent === 'Manual' && Number(m.academy_synced) === 1) return false;
    return true;
  });

  // 3. Sort the final list
  const sortedManagers = [...filteredManagers].sort((a, b) => {
    if (!sortConfig.key) return 0;
    // Sort the store column on the label the table actually shows, so the
    // folded spellings land next to the rest of their store.
    const shown = (m: Manager) =>
      sortConfig.key === 'store' ? canonicalStore(m.store)
      : sortConfig.key === 'todays_status' ? todaysStatus(m)
      : m[sortConfig.key as keyof Manager];
    let aVal = shown(a) || '';
    let bVal = shown(b) || '';
    
    if (typeof aVal === 'string') aVal = aVal.toLowerCase();
    if (typeof bVal === 'string') bVal = bVal.toLowerCase();

    if (aVal < bVal) return sortConfig.direction === 'ascending' ? -1 : 1;
    if (aVal > bVal) return sortConfig.direction === 'ascending' ? 1 : -1;
    return 0;
  });

  const SortIcon = ({ columnKey }: { columnKey: keyof Manager }) => {
      const isActive = sortConfig.key === columnKey;
      const isAscending = sortConfig.direction === 'ascending';

      return (
        <svg 
          className={`inline-block w-4 h-4 ml-1 ${
            isActive ? 'text-cyan-500 opacity-100' : 'text-gray-300 opacity-0 group-hover:opacity-50'
          }`}
          style={{ 
            transform: isActive && !isAscending ? 'rotate(180deg)' : 'rotate(0deg)',
            transition: 'transform 0.4s cubic-bezier(0.4, 0, 0.2, 1)'
          }}
          fill="none" 
          stroke="currentColor" 
          viewBox="0 0 24 24"
        >
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2.5} d="M5 15l7-7 7 7" />
        </svg>
      );
    };

  const MissingChips = ({ manager }: { manager: Manager }) => {
    const missing = missingFields(manager);
    if (missing.length === 0) return null;

    return (
      <div className="flex flex-wrap gap-1 mt-1">
        {missing.map(field => (
          <span
            key={field}
            className="px-2 py-0.5 text-[10px] font-bold uppercase tracking-tight rounded-full bg-amber-100 text-amber-700 border border-amber-200"
          >
            No {field}
          </span>
        ))}
      </div>
    );
  };

  // "Changed 10 days ago · Hitter -> Mentor", for the status pill tooltips.
  // Deliberately says nothing rather than guessing when the date is missing:
  // an unstamped row means no change has been recorded yet, not that the
  // person has held the tier since the beginning of time.
  const statusChangeTitle = (m: Manager) => {
    if (!m.status_changed_on) return 'No tier change recorded yet';

    const changed = new Date(String(m.status_changed_on).replace(' ', 'T'));
    if (isNaN(changed.getTime())) return 'No tier change recorded yet';

    // Counted in calendar days, not elapsed hours. A tier that moved at 6am
    // yesterday is "yesterday" when you look at 5am today, which flooring the
    // raw difference would call "today".
    const midnight = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const days = Math.round((midnight(new Date()) - midnight(changed)) / 86400000);
    const when =
      days <= 0 ? 'today' :
      days === 1 ? 'yesterday' :
      `${days} days ago`;

    // Both ends from what was stored at the change, not the live feed: somebody
    // who moved Hitter -> Builder and has since climbed back would otherwise
    // read "Hitter -> Hitter".
    const from = m.previous_status && m.todays_status ? `${m.previous_status} \u2192 ${m.todays_status}` : '';
    return from ? `Last changed ${when} \u00b7 ${from}` : `Last changed ${when}`;
  };

  const getStatusColor = (status: string) => {
    if (!status || status === '—') return 'bg-gray-100 text-gray-500';
    const s = status.toUpperCase();
    if (s === 'MENTOR') return 'bg-emerald-100 text-emerald-700 border-emerald-200';
    if (s === 'HITTER') return 'bg-blue-100 text-blue-700 border-blue-200';
    if (s === 'BUILDER') return 'bg-yellow-100 text-yellow-700 border-yellow-200';
    if (s === 'UNDERPERFORMER') return 'bg-red-100 text-red-700 border-red-200';
    return 'bg-gray-100 text-gray-700 border-gray-200';
  };

  if (authLoading) {
    return (
      <div className="min-h-screen flex flex-col items-center justify-center">
        <div className="w-12 h-12 border-4 border-cyan-200 border-t-cyan-600 rounded-full animate-spin"></div>
        <p className="mt-4 text-white font-medium animate-pulse">Verifying Access...</p>
      </div>
    );
  }

  if (!userProfile) {
    return <Login />;
  }

  return (
    <div className="min-h-screen p-6 md:p-12 lg:p-4 xl:p-12 relative z-10">
      <div className="max-w-7xl mx-auto">
        
        <div className="mb-8 flex flex-col md:flex-row justify-between items-start md:items-center text-left gap-4">
          <div>
            <div className="flex items-center gap-3 md:gap-4">
              <img src={logoImg} alt="Performance Pulse Logo" className="w-10 h-10 md:w-16 md:h-16 drop-shadow-lg" />
              <h1 className="text-2xl md:text-5xl font-extrabold text-white tracking-tight drop-shadow-md whitespace-nowrap">
                Performance <span className="text-cyan-300">Pulse</span>
              </h1>
            </div>
            <p className="text-blue-100 mt-2 font-medium">Daily Notification Status Dashboard</p>
          </div>
          <div className="flex flex-col items-center md:items-end bg-black/20 backdrop-blur-md px-5 py-3 rounded-2xl border border-white/10">
            <span className="text-white font-medium text-sm">
              Logged in as <strong className="text-cyan-300">{userProfile.display_name}</strong>
            </span>
          </div>
        </div>

        {isAdmin && incompleteManagers.length > 0 && (
          <div className="bg-amber-50/90 backdrop-blur-xl shadow-lg rounded-3xl p-6 mb-8 border border-amber-200">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 mb-4">
              <div>
                <h2 className="text-xl font-bold text-amber-900">
                  {incompleteManagers.length} {incompleteManagers.length === 1 ? 'person is' : 'people are'} missing information
                </h2>
                <p className="text-sm text-amber-800/80 mt-1">
                  Their Academy account doesn't have it. Fill it in here and the daily sync will leave your answer alone.
                </p>
              </div>
              <button
                type="button"
                onClick={() => { setFilterSent('NeedsInfo'); setFilterStore('All'); setFilterRole('All'); }}
                className="shrink-0 bg-white border-2 border-amber-400 text-amber-800 hover:bg-amber-400 hover:text-white px-5 py-2.5 rounded-xl font-bold text-sm shadow-sm transition-all duration-200 active:scale-95"
              >
                Show only these
              </button>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
              {incompleteManagers.map(m => (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => openEditor(m)}
                  className="flex items-center justify-between gap-3 text-left bg-white/70 hover:bg-white border border-amber-200 rounded-xl px-4 py-3 transition-colors active:scale-[0.99]"
                >
                  <div className="min-w-0">
                    <div className="font-bold text-gray-800 truncate">
                      {`${m.first_name || ''} ${m.last_name || ''}`.trim() || 'Unnamed account'}
                    </div>
                    <div className="text-xs text-gray-500 truncate">{canonicalStore(m.store) || 'No store on file'}</div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <span className="text-[11px] font-semibold text-amber-800 hidden sm:inline">
                      Missing {missingFields(m).join(', ')}
                    </span>
                    <span className="text-cyan-700 font-bold text-xs uppercase tracking-wider">Fill in</span>
                  </div>
                </button>
              ))}
            </div>
          </div>
        )}

        {isAdmin && (
          <div className="bg-white/80 backdrop-blur-xl shadow-lg rounded-3xl p-6 mb-8 border border-white/40">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 mb-4">
              <div>
                <h2 className="text-xl font-bold text-gray-800">Add new Team Member</h2>
                <p className="text-sm text-gray-500 mt-1">
                  The roster fills itself in each morning. Use this form for anyone it hasn't picked up.
                </p>
              </div>
            </div>

            <form onSubmit={handleAddManager} className="grid grid-cols-1 md:grid-cols-6 gap-4">
              <input type="text" placeholder="First Name" required 
                className="bg-white/60 border border-gray-200 text-gray-800 p-3 rounded-xl focus:outline-none focus:ring-2 focus:ring-cyan-400 transition-all shadow-sm"
                value={newManager.first_name} onChange={e => setNewManager({...newManager, first_name: e.target.value})} />
              
              <input type="text" placeholder="Last Name" required 
                className="bg-white/60 border border-gray-200 text-gray-800 p-3 rounded-xl focus:outline-none focus:ring-2 focus:ring-cyan-400 transition-all shadow-sm"
                value={newManager.last_name} onChange={e => setNewManager({...newManager, last_name: e.target.value})} />
              
              <select 
                className="bg-white/60 border border-gray-200 text-gray-800 p-3 pr-6 rounded-xl focus:outline-none focus:ring-2 focus:ring-cyan-400 transition-all shadow-sm" 
                value={newManager.role} onChange={e => setNewManager({...newManager, role: e.target.value})}>
                {ROLES.map(role => (<option key={role} value={role}>{role}</option>))}
              </select>

              <input type="text" placeholder="Phone (e.g. 1765...)" required 
                className="bg-white/60 border border-gray-200 text-gray-800 p-3 rounded-xl focus:outline-none focus:ring-2 focus:ring-cyan-400 transition-all shadow-sm"
                value={newManager.phone_number} onChange={e => setNewManager({...newManager, phone_number: e.target.value})} />
              
              <select 
                className="bg-white/60 border border-gray-200 text-gray-800 p-3 pr-6 rounded-xl focus:outline-none focus:ring-2 focus:ring-cyan-400 transition-all shadow-sm" 
                value={newManager.store} onChange={e => setNewManager({...newManager, store: e.target.value})}>
                {STORES.map(store => (<option key={store} value={store}>{store}</option>))}
              </select>

              <button type="submit" 
                className="bg-gradient-to-r from-cyan-500 via-blue-600 to-green-400 bg-[length:200%_auto] hover:bg-[right_center] text-white px-6 py-3 rounded-xl font-bold shadow-md hover:shadow-lg hover:-translate-y-0.5 active:scale-95 active:translate-y-0 active:shadow-sm transition-all duration-200 ease-out">
                + Add
              </button>
            </form>
          </div>
        )}

        <div className="bg-white/80 backdrop-blur-xl shadow-md rounded-2xl p-4 mb-6 border border-white/40 flex flex-col md:flex-row flex-wrap gap-4 items-center">
          <div className="flex items-center w-full md:w-auto">
            <span className="font-bold text-gray-700 mr-2">Filters:</span>
          </div>
          
          <div className="grid grid-cols-1 sm:grid-cols-2 md:flex md:flex-wrap gap-3 w-full md:w-auto flex-1">
            {isSuperUser && (
              <select 
                className="bg-white border border-gray-200 text-gray-700 p-2 pr-5 rounded-lg focus:outline-none focus:ring-2 focus:ring-cyan-400 text-sm"
                value={filterStore} onChange={e => setFilterStore(e.target.value)}
              >
                <option value="All">All Stores</option>
                {STORES.map(store => <option key={store} value={store}>{store}</option>)}
              </select>
            )}

            <select 
              className="bg-white border border-gray-200 text-gray-700 p-2 pr-5 rounded-lg focus:outline-none focus:ring-2 focus:ring-cyan-400 text-sm"
              value={filterRole} onChange={e => setFilterRole(e.target.value)}
            >
              <option value="All">All Roles</option>
              {ROLES.map(role => <option key={role} value={role}>{role}</option>)}
            </select>

            <select 
              className="bg-white border border-gray-200 text-gray-700 p-2 pr-5 rounded-lg focus:outline-none focus:ring-2 focus:ring-cyan-400 text-sm"
              value={filterSent} onChange={e => setFilterSent(e.target.value)}
            >
              <option value="All">All Sent Statuses</option>
              <option value="Sent">Sent Only</option>
              <option value="Unsent">Unsent Only</option>
              <option value="Unsubscribed">Unsubscribed</option>
              <option value="Departed">No Longer With Us</option>
              <option value="NeedsInfo">Missing Info</option>
              <option value="Manual">Not from Academy</option>
              <option value="NeedsPhone">Needs Phone</option>
            </select>
          </div>
          
          <div className="text-sm text-gray-500 font-medium w-full md:w-auto text-center md:text-right">
            <div>Showing {sortedManagers.length} of {viewableManagers.length}</div>
            {/* Says where the status column is coming from, so a stale column
                is recognisable as stale rather than read as the truth. */}
            {live ? (
              <div className="text-xs text-emerald-700 mt-0.5 flex items-center gap-1.5 justify-center md:justify-end">
                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                Live · {live.month}
                {live.lastRefreshed && (
                  <span className="text-gray-400">
                    · updated {new Date(live.lastRefreshed).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}
                  </span>
                )}
              </div>
            ) : (
              <div className="text-xs text-gray-400 mt-0.5">Statuses as last written by the daily run</div>
            )}
          </div>
        </div>

        <div className="bg-white/90 backdrop-blur-xl shadow-2xl rounded-3xl border border-white/40 transition-all duration-300 overflow-hidden">
          {loading ? (
            <div className="flex flex-col items-center justify-center py-20">
              <div className="w-12 h-12 border-4 border-cyan-200 border-t-cyan-600 rounded-full animate-spin"></div>
              <p className="mt-4 text-cyan-800 font-medium animate-pulse">Loading data...</p>
            </div>
          ) : (
            <>
              {/* Desktop Table View - Hidden on mobile */}
              <div className="hidden lg:block">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="bg-gray-50/50 border-b border-gray-200 text-gray-500 uppercase text-xs tracking-wider select-none [&>th:first-child]:pl-7 [&>th:last-child]:pr-7">
                      <th className="px-2.5 py-4 font-semibold cursor-pointer group hover:bg-gray-100 transition-colors text-left" onClick={() => handleSort('first_name')}>
                        <div className="flex items-center">Name <SortIcon columnKey="first_name" /></div>
                      </th>
                      <th className="px-2.5 py-4 font-semibold cursor-pointer group hover:bg-gray-100 transition-colors text-left" onClick={() => handleSort('store')}>
                        <div className="flex items-center">Store <SortIcon columnKey="store" /></div>
                      </th>
                      <th className="px-2.5 py-4 font-semibold cursor-pointer group hover:bg-gray-100 transition-colors text-left" onClick={() => handleSort('role')}>
                        <div className="flex items-center">Role <SortIcon columnKey="role" /></div>
                      </th>
                      <th className="px-2.5 py-4 font-semibold text-left">Phone</th>
                      <th className="px-2.5 py-4 font-semibold cursor-pointer group hover:bg-gray-100 transition-colors text-left" onClick={() => handleSort('yesterdays_status')}>
                        <div className="flex items-center text-xs">Yesterday's Status <SortIcon columnKey="yesterdays_status" /></div>
                      </th>
                      <th className="px-2.5 py-4 font-semibold cursor-pointer group hover:bg-gray-100 transition-colors text-left" onClick={() => handleSort('todays_status')}>
                        <div className="flex items-center text-xs">Today's Status <SortIcon columnKey="todays_status" /></div>
                      </th>
                      <th className="px-2.5 py-4 font-semibold text-left cursor-pointer group hover:bg-gray-100 transition-colors" onClick={() => handleSort('message_sent')}>
                        <div className="flex items-center justify-start ml-2">Sent? <SortIcon columnKey="message_sent" /></div>
                      </th>
                      {isAdmin && <th className="px-2.5 py-4 font-semibold text-left">Actions</th>}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-gray-100">
                    {sortedManagers.map((m, index) => (
                      <tr 
                        key={m.id} 
                        className="hover:bg-cyan-50/50 transition-colors duration-200 animate-fade-in-up relative hover:z-50 [&>td:first-child]:pl-7 [&>td:last-child]:pr-7"
                        style={{ animationDelay: `${index * 0.05}s` }}
                      >
                        <td className="px-2.5 py-4">
                          <div className="font-bold text-gray-800 whitespace-nowrap">
                            {`${m.first_name || ''} ${m.last_name || ''}`.trim() || 'Unnamed account'}
                          </div>
                          <MissingChips manager={m} />
                        </td>
                        <td className="px-2.5 py-4 text-gray-600 font-medium">
                          {canonicalStore(m.store)}
                        </td>
                        <td className="px-2.5 py-4 text-gray-600 font-medium text-sm leading-tight">
                          {m.role || '—'}
                        </td>
                        <td className="px-2.5 py-4 whitespace-nowrap text-gray-500 text-[13px] tabular-nums">
                          {String(m.phone_number || '').trim() ? m.phone_number : (
                            <span className="px-2 py-0.5 text-[10px] font-bold uppercase tracking-tighter rounded-full bg-amber-100 text-amber-700 border border-amber-200">
                              Needs Phone
                            </span>
                          )}
                        </td>
                        <td className="px-2.5 py-4 whitespace-nowrap">
                          <span title={statusChangeTitle(m)} className={`px-2.5 py-1 text-[11px] font-bold rounded-full border shadow-sm whitespace-nowrap cursor-help ${getStatusColor(m.yesterdays_status)}`}>
                            {m.yesterdays_status || '—'}
                          </span>
                        </td>
                        <td className="px-2.5 py-4 whitespace-nowrap">
                          <span title={statusChangeTitle(m)} className={`px-2.5 py-1 text-[11px] font-bold rounded-full border shadow-sm whitespace-nowrap cursor-help ${getStatusColor(todaysStatus(m))}`}>
                            {todaysStatus(m) || '—'}
                          </span>
                        </td>
                        <td className="px-2.5 py-4 whitespace-nowrap text-left">
                          <div className="relative inline-flex flex-col items-center justify-center group hover:z-50 ml-2">
                            <div
                              onClick={() => {
                                if (Number(m.unsubscribed) === 1) {
                                  setSelectedMessage("Unsubscribed");
                                } else if (isStartOfMonth) {
                                  setSelectedMessage("Texts resume on the 10th of the month.");
                                } else if (Number(m.message_sent) === 1) {
                                  setSelectedMessage(m.message || "No message sent.");
                                } else {
                                  setSelectedMessage("No message sent today.");
                                }
                              }}
                              className={`w-20 h-9 rounded-xl flex items-center justify-center border-2 transition-all active:scale-95 cursor-pointer ${
                                Number(m.unsubscribed) === 1
                                  ? 'bg-orange-500 border-orange-500 text-white shadow-md shadow-orange-200'
                                  : isStartOfMonth
                                    ? 'bg-gray-400 border-gray-400 text-white shadow-md shadow-gray-200'
                                    : Number(m.message_sent) === 1
                                      ? 'bg-cyan-500 border-cyan-500 text-white shadow-md shadow-cyan-200'
                                      : 'bg-white border-gray-300'
                              }`}
                            >
                              {Number(m.unsubscribed) === 1 ? (
                                <span className="text-[10px] text-white font-bold uppercase tracking-tighter px-1">Unsubscribed</span>
                              ) : isStartOfMonth ? (
                                <span className="text-[10px] text-white font-bold uppercase tracking-tighter px-1">Paused</span>
                              ) : Number(m.message_sent) === 1 ? (
                                <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={3} d="M5 13l4 4L19 7" />
                                </svg>
                              ) : (
                                <span className="text-[10px] text-gray-400 font-bold uppercase tracking-tighter px-1">No Text Sent</span>
                              )}
                            </div>
                            <div className="absolute right-full top-1/2 -translate-y-1/2 mr-3 w-max max-w-xs bg-gray-900 text-white text-xs px-4 py-3 rounded-xl shadow-2xl opacity-0 invisible group-hover:opacity-100 group-hover:visible transition-all duration-200 z-[100] pointer-events-none whitespace-pre-wrap border border-gray-700 text-left">
                              {Number(m.unsubscribed) === 1
                                ? 'Unsubscribed'
                                : isStartOfMonth ? 'Texts resume on the 10th of the month.'
                                : Number(m.message_sent) === 1 && m.message ? m.message
                                : 'No message sent today.'}
                              <div className="absolute left-full top-1/2 -translate-y-1/2 border-[6px] border-transparent border-l-gray-900"></div>
                            </div>
                          </div>
                        </td>
                        {isAdmin && (
                          <td className="px-2.5 py-4 whitespace-nowrap text-center">
                            <div className="flex items-center gap-1.5">
                              <button
                                onClick={() => openEditor(m)}
                                className="bg-cyan-100 text-cyan-700 hover:bg-cyan-500 hover:text-white px-2.5 py-1 rounded-full text-[11px] font-bold transition-colors duration-200 shadow-sm"
                              >
                                Edit
                              </button>
                              {/* Departing is the everyday action; deleting is
                                  for a row that should never have existed. */}
                              <button
                                onClick={() => handleDepartedToggle(m)}
                                className="bg-amber-100 text-amber-700 hover:bg-amber-500 hover:text-white px-2.5 py-1 rounded-full text-[11px] font-bold transition-colors duration-200 shadow-sm"
                              >
                                {hasLeft(m) ? 'Reinstate' : 'Left'}
                              </button>
                              <button 
                                onClick={() => handleDeleteManager(m.id)}
                                className="bg-rose-100 text-rose-600 hover:bg-rose-500 hover:text-white px-2.5 py-1 rounded-full text-[11px] font-bold transition-colors duration-200 shadow-sm"
                              >
                                Delete
                              </button>
                            </div>
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {/* Mobile Card View - Shown on mobile */}
              <div className="lg:hidden grid grid-cols-1 gap-4 p-4">
                {sortedManagers.map((m, index) => (
                  <div 
                    key={m.id}
                    className="bg-white/60 backdrop-blur-md rounded-2xl p-5 border border-white/60 shadow-lg relative animate-fade-in-up"
                    style={{ animationDelay: `${index * 0.05}s` }}
                  >
                    <div className="flex justify-between items-start mb-4">
                      <div>
                        <div className="text-lg font-bold text-gray-800">
                          {`${m.first_name || ''} ${m.last_name || ''}`.trim() || 'Unnamed account'}
                        </div>
                        <div className="text-sm text-cyan-700 font-semibold">{canonicalStore(m.store) || 'No store on file'}</div>
                        <div className="text-xs text-gray-500 mt-1 uppercase tracking-wider">{m.role || '—'}</div>
                        <MissingChips manager={m} />
                      </div>
                      
                      <div className="relative group">
                        <div
                          onClick={() => {
                            if (Number(m.unsubscribed) === 1) {
                              setSelectedMessage("Unsubscribed");
                            } else if (isStartOfMonth) {
                              setSelectedMessage("Texts resume on the 10th of the month.");
                            } else if (Number(m.message_sent) === 1) {
                              setSelectedMessage(m.message || "No message sent.");
                            } else {
                              setSelectedMessage("No message sent today.");
                            }
                          }}
                          className={`w-24 h-10 rounded-xl flex items-center justify-center border-2 transition-all active:scale-95 cursor-pointer ${
                            Number(m.unsubscribed) === 1
                              ? 'bg-orange-500 border-orange-500 text-white shadow-md shadow-orange-200'
                              : isStartOfMonth
                                ? 'bg-gray-400 border-gray-400 text-white shadow-md shadow-gray-200'
                                : Number(m.message_sent) === 1
                                  ? 'bg-cyan-500 border-cyan-500 text-white shadow-md shadow-cyan-200'
                                  : 'bg-white border-gray-300'
                          }`}
                        >
                          {Number(m.unsubscribed) === 1 ? (
                            <span className="text-[10px] text-white font-bold uppercase tracking-tighter px-1">Unsubscribed</span>
                          ) : isStartOfMonth ? (
                            <span className="text-[10px] text-white font-bold uppercase tracking-tighter px-1">Paused</span>
                          ) : Number(m.message_sent) === 1 ? (
                            <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={3} d="M5 13l4 4L19 7" />
                            </svg>
                          ) : (
                            <span className="text-[10px] text-gray-400 font-bold">No Text Sent</span>
                          )}
                        </div>
                        <div className="absolute right-0 top-full mt-3 w-64 bg-gray-900 text-white text-xs px-4 py-3 rounded-xl shadow-2xl opacity-0 invisible group-hover:opacity-100 group-hover:visible transition-all duration-200 z-[100] pointer-events-none whitespace-pre-wrap border border-gray-700 text-left hidden lg:block">
                          {Number(m.unsubscribed) === 1
                            ? 'Unsubscribed'
                            : isStartOfMonth ? 'Texts resume on the 10th of the month.'
                            : Number(m.message_sent) === 1 && m.message ? m.message
                            : 'No message sent today.'}
                          <div className="absolute right-4 bottom-full border-[6px] border-transparent border-b-gray-900"></div>
                        </div>
                      </div>
                    </div>

                    <div className="grid grid-cols-2 gap-4 mb-4">
                      <div className="bg-gray-50/50 p-3 rounded-xl border border-gray-100">
                        <div className="text-[10px] text-gray-400 uppercase font-bold mb-1">Yesterday</div>
                        <span title={statusChangeTitle(m)} className={`px-2 py-0.5 text-[10px] font-bold rounded-full border inline-block ${getStatusColor(m.yesterdays_status)}`}>
                          {m.yesterdays_status || '—'}
                        </span>
                      </div>
                      <div className="bg-gray-50/50 p-3 rounded-xl border border-gray-100 shadow-sm">
                        <div className="text-[10px] text-gray-400 uppercase font-bold mb-1">Today</div>
                        <span title={statusChangeTitle(m)} className={`px-2 py-0.5 text-[10px] font-bold rounded-full border inline-block ${getStatusColor(todaysStatus(m))}`}>
                          {todaysStatus(m) || '—'}
                        </span>
                      </div>
                    </div>

                    <div className="flex justify-between items-center pt-3 border-t border-gray-100">
                      <div className="text-sm text-gray-500 font-medium">
                        {String(m.phone_number || '').trim() ? m.phone_number : (
                          <span className="px-3 py-1 text-[10px] font-bold uppercase tracking-tighter rounded-full bg-amber-100 text-amber-700 border border-amber-200">
                            Needs Phone
                          </span>
                        )}
                      </div>
                      {isAdmin && (
                        <div className="flex items-center gap-3">
                          <button
                            onClick={() => openEditor(m)}
                            className="text-cyan-600 hover:text-cyan-800 font-bold text-xs uppercase tracking-widest px-2 py-1"
                          >
                            Edit
                          </button>
                          <button
                            onClick={() => handleDepartedToggle(m)}
                            className="text-amber-600 hover:text-amber-800 font-bold text-xs uppercase tracking-widest px-2 py-1"
                          >
                            {hasLeft(m) ? 'Reinstate' : 'Left'}
                          </button>
                          <button 
                            onClick={() => handleDeleteManager(m.id)}
                            className="text-rose-500 hover:text-rose-700 font-bold text-xs uppercase tracking-widest px-2 py-1"
                          >
                            Delete
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </>
          )}
        </div>
      </div>

      {/* Fill-in-the-blanks editor for a person whose Academy account is short
          on details. Everything changed here is pinned against the sync. */}
      {editing && (
        <div
          className="fixed inset-0 z-[999] flex items-center justify-center p-6 bg-black/60 backdrop-blur-sm animate-in fade-in duration-200"
          onClick={() => !savingEdit && setEditing(null)}
        >
          <form
            onSubmit={handleSaveEdit}
            className="bg-white rounded-3xl p-8 max-w-lg w-full shadow-2xl animate-in zoom-in-95 duration-200 max-h-[90vh] overflow-y-auto"
            onClick={e => e.stopPropagation()}
          >
            <div className="flex justify-between items-start mb-2">
              <div>
                <h3 className="text-xl font-bold text-gray-800">Fill in missing info</h3>
                <p className="text-sm text-gray-500 mt-1">
                  {missingFields(editing).length > 0
                    ? `Academy has no ${missingFields(editing).join(', ').toLowerCase()} for this account.`
                    : 'Everything is on file. Corrections here override Academy.'}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setEditing(null)}
                className="text-gray-400 hover:text-gray-600 p-2 -mt-2 -mr-2"
              >
                <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 mt-6">
              <label className="text-sm font-semibold text-gray-600">
                First Name
                <input
                  type="text"
                  className="mt-1 w-full bg-gray-50 border border-gray-200 text-gray-800 p-3 rounded-xl focus:outline-none focus:ring-2 focus:ring-cyan-400"
                  value={editDraft.first_name}
                  onChange={e => setEditDraft({ ...editDraft, first_name: e.target.value })}
                />
              </label>

              <label className="text-sm font-semibold text-gray-600">
                Last Name
                <input
                  type="text"
                  className="mt-1 w-full bg-gray-50 border border-gray-200 text-gray-800 p-3 rounded-xl focus:outline-none focus:ring-2 focus:ring-cyan-400"
                  value={editDraft.last_name}
                  onChange={e => setEditDraft({ ...editDraft, last_name: e.target.value })}
                />
              </label>

              <label className="text-sm font-semibold text-gray-600">
                Phone
                <input
                  type="tel"
                  placeholder="765-555-0142"
                  className="mt-1 w-full bg-gray-50 border border-gray-200 text-gray-800 p-3 rounded-xl focus:outline-none focus:ring-2 focus:ring-cyan-400 tabular-nums"
                  value={editDraft.phone_number}
                  onChange={e => setEditDraft({ ...editDraft, phone_number: e.target.value })}
                />
              </label>

              <label className="text-sm font-semibold text-gray-600">
                Role
                <select
                  className="mt-1 w-full bg-gray-50 border border-gray-200 text-gray-800 p-3 rounded-xl focus:outline-none focus:ring-2 focus:ring-cyan-400"
                  value={editDraft.role}
                  onChange={e => setEditDraft({ ...editDraft, role: e.target.value })}
                >
                  <option value="">— Pick a role —</option>
                  {ROLES.map(role => <option key={role} value={role}>{role}</option>)}
                  {editDraft.role && !ROLES.includes(editDraft.role) && (
                    <option value={editDraft.role}>{editDraft.role}</option>
                  )}
                </select>
              </label>

              <label className="text-sm font-semibold text-gray-600 sm:col-span-2">
                Store
                <select
                  className="mt-1 w-full bg-gray-50 border border-gray-200 text-gray-800 p-3 rounded-xl focus:outline-none focus:ring-2 focus:ring-cyan-400"
                  value={editDraft.store}
                  onChange={e => setEditDraft({ ...editDraft, store: e.target.value })}
                >
                  <option value="">— Pick a store —</option>
                  {STORES.map(store => <option key={store} value={store}>{store}</option>)}
                  {/* Whatever Academy had, if it isn't one of ours, so picking
                      the right store is a change and not a silent no-op. */}
                  {editDraft.store && !STORES.includes(editDraft.store) && (
                    <option value={editDraft.store}>{editDraft.store} (not a Pulse store)</option>
                  )}
                </select>
              </label>
            </div>

            {editError && (
              <div className="mt-4 rounded-2xl border border-rose-200 bg-rose-50 text-rose-800 text-sm font-semibold p-3">
                {editError}
              </div>
            )}

            <p className="mt-4 text-xs text-gray-400 leading-relaxed">
              Saved here, it stays here — the morning Academy sync will not overwrite a field you filled in.
            </p>

            <div className="mt-6 flex gap-3">
              <button
                type="button"
                onClick={() => setEditing(null)}
                disabled={savingEdit}
                className="flex-1 bg-gray-100 text-gray-600 font-bold py-4 rounded-2xl hover:bg-gray-200 active:scale-95 transition-all disabled:opacity-60"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={savingEdit}
                className="flex-1 bg-cyan-600 text-white font-bold py-4 rounded-2xl shadow-lg shadow-cyan-100 hover:bg-cyan-700 active:scale-95 transition-all disabled:opacity-60 disabled:cursor-wait"
              >
                {savingEdit ? 'Saving…' : 'Save'}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Message Modal for Mobile/Tablets */}
      {selectedMessage !== null && (
        <div 
          className="fixed inset-0 z-[999] flex items-center justify-center p-6 bg-black/60 backdrop-blur-sm animate-in fade-in duration-200"
          onClick={() => setSelectedMessage(null)}
        >
          <div 
            className="bg-white rounded-3xl p-8 max-w-lg w-full shadow-2xl animate-in zoom-in-95 duration-200"
            onClick={e => e.stopPropagation()}
          >
            <div className="flex justify-between items-center mb-6">
              <h3 className="text-xl font-bold text-gray-800">
                {selectedMessage === 'Unsubscribed' ? 'Unsubscribed' : 'Message Sent'}
              </h3>
              <button 
                onClick={() => setSelectedMessage(null)}
                className="text-gray-400 hover:text-gray-600 p-2"
              >
                <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M6 18L18 6M6 6l12 12" />
                </svg>
              </button>
            </div>
            <div className="bg-gray-50 p-6 rounded-2xl border border-gray-100 text-gray-700 whitespace-pre-wrap leading-relaxed">
              {selectedMessage}
            </div>
            <button 
              onClick={() => setSelectedMessage(null)}
              className="mt-8 w-full bg-cyan-600 text-white font-bold py-4 rounded-2xl shadow-lg shadow-cyan-100 hover:bg-cyan-700 active:scale-95 transition-all"
            >
              Close
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export default App;