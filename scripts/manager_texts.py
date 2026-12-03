import os
import sys
import json
import ftplib
import io
import time
import re
import unicodedata
import requests
from datetime import datetime
from zoneinfo import ZoneInfo
from twilio.rest import Client

# --- CONFIGURATION ---
FTP_HOST = os.environ.get("FTP_HOST")
FTP_USER = os.environ.get("FTP_USER")
FTP_PASS = os.environ.get("FTP_PASS")

TARGET_DIR = "/public_html/pacesetterNotifications"
TARGET_FILENAME = "financeManagerNotifications.json"

# Where the statuses come from. This used to be a Looker Studio PDF mailed out
# nightly, parsed off page 5 — which broke when the sheet behind it broke, and
# silently missed every manager the report pushed onto a second page. The
# numbers now come from SnowflakeConnect's financeManagers feed: the same
# Pacesetter Report rows the finance dashboard scores, one record per manager
# per month, with the tier already computed.
SNOWFLAKE_API_BASE = os.environ.get(
    "SNOWFLAKE_API_BASE", "https://snowflake.rohrmanacademy.com/api"
).rstrip("/")
SNOWFLAKE_API_KEY = os.environ.get("SNOWFLAKE_API_KEY")

# How old the API's cached refresh can be before the run says so. The server
# re-queries Snowflake every 90 minutes, so anything past a few hours means the
# refresh loop is stuck and today's numbers are not actually today's.
SNOWFLAKE_STALE_AFTER_HOURS = 6

# SnowflakeConnect spells the bottom tier "Under Performer"; every message
# template, the dashboard and the stored history use one word. Fold it on the
# way in so a spelling difference never reads as a status change.
STATUS_SPELLINGS = {
    "under performer": "Underperformer",
    "underperformer": "Underperformer",
    "mentor": "Mentor",
    "hitter": "Hitter",
    "builder": "Builder",
}

# Stamped on every row this script writes, so a later run can tell which source
# a stored day came from and refuse to text across a source change.
DATA_SOURCE = "snowflake"

# How long a finance manager can go without writing a single deal before this
# job takes them off the roster. Somebody still on the desk sells something
# inside a fortnight; somebody who has left never will.
#
# Recorded as a departure rather than a deleted row, and not because the record
# is precious: their Academy account still reads Finance Manager the day after
# they leave, so a deleted row is simply re-added as a new hire by the next
# morning's roster sync. A departure is the only removal that actually sticks.
# It also means a fortnight of medical leave costs one click to undo instead of
# re-typing somebody's cell number.
DEPART_AFTER_DAYS = int(os.environ.get("DEPART_AFTER_DAYS", "14"))

TWILIO_SID = os.environ.get("TWILIO_ACCOUNT_SID")
TWILIO_TOKEN = os.environ.get("TWILIO_AUTH_TOKEN")
TWILIO_FROM = os.environ.get("TWILIO_FROM_NUMBER")

# Seeding switch. The script texts on a change between the last stored report
# day and today, so if the job has been paused for a while that comparison
# spans the whole gap and nearly everyone looks like they changed status. Run
# once with SKIP_TEXTS=1 to refresh the stored baseline silently, then run
# normally from the next day on.
SKIP_TEXTS = os.environ.get("SKIP_TEXTS", "").strip().lower() in ("1", "true", "yes")

# What a run does is decided by the Indiana clock when it starts, not by which
# cron line GitHub finally got around to firing. The workflow used to label the
# 6 AM lines STATUS_REFRESH and trust a separate morning line to text — but
# GitHub starts schedules hours late and sometimes never (Saturday Oct 18, 2026
# the texting line simply did not run): the delayed "6 AM" refresh landed after
# the send time, recorded the day's status changes silently, and the texts for
# them were lost for good.
#
# Now every scheduled run is the same job. A run starting before the send time
# below (9:30 AM, Indiana wall clock year-round) only refreshes the dashboard
# statuses. The first run to start at or after it, Monday to Saturday, sends
# the texts and stamps today's stored rows "Texted"; every later run sees the
# stamp and exits. The comparison baseline is the last STAMPED day, so a
# refresh can never swallow a change — if GitHub drops every texting chance
# one day, the next day's texting run still compares against the last day that
# was actually texted and catches up.
TEXT_SEND_HOUR, TEXT_SEND_MINUTE = 9, 30

API_BASE = "https://rohrmanacademy.com/wp-json/finance/v1"

def normalize_status(raw):
    """The tier name in the spelling the rest of this script speaks."""
    return STATUS_SPELLINGS.get(str(raw or "").strip().lower(), str(raw or "").strip())


def fetch_manager_month(today, today_str):
    """Today's standings for every finance manager, from SnowflakeConnect.

    Returns rows in the same shape the stored history has always used, so the
    day-over-day comparison, the FTP file and the texting logic below are
    unchanged — only where the numbers come from has moved.

    Month-to-date by design: financeManagers holds one record per manager per
    month, and the tier is recomputed from the month's deals on every refresh,
    which is exactly what the old report showed.
    """
    if not SNOWFLAKE_API_KEY:
        print("❌ SNOWFLAKE_API_KEY is not set — cannot read the standings.")
        return []

    month_label = today.strftime("%b %Y")  # "Aug 2026", the feed's Month key
    payload = None

    for attempt in range(1, 4):
        try:
            response = requests.get(
                f"{SNOWFLAKE_API_BASE}/reports/financeManagers",
                headers={"X-API-Key": SNOWFLAKE_API_KEY},
                timeout=90,
            )
            if response.status_code == 401:
                print("❌ SnowflakeConnect rejected the API key (401). Check SNOWFLAKE_API_KEY.")
                return []
            response.raise_for_status()
            payload = response.json()
            break
        except Exception as e:
            print(f"⚠️  financeManagers fetch attempt {attempt} failed: {e}")
            if attempt < 3:
                time.sleep(5)

    if not payload:
        print("❌ Could not reach SnowflakeConnect after 3 attempts.")
        return []

    # The API serves a cache it refreshes on its own schedule. A stale cache
    # still answers 200, so the age is worth saying out loud rather than
    # texting people about numbers from days ago.
    refreshed = payload.get("lastRefreshed")
    if refreshed:
        try:
            age = datetime.now(ZoneInfo("UTC")) - datetime.fromisoformat(
                refreshed.replace("Z", "+00:00")
            )
            hours = age.total_seconds() / 3600
            note = "⚠️ " if hours > SNOWFLAKE_STALE_AFTER_HOURS else "ℹ️ "
            print(f"{note} SnowflakeConnect last refreshed {refreshed} ({hours:.1f}h ago).")
            if hours > SNOWFLAKE_STALE_AFTER_HOURS:
                print("    The refresh loop looks stuck — today's standings may not be today's.")
        except Exception:
            pass

    rows = payload.get("data") or []
    month_rows = [r for r in rows if str(r.get("Month", "")).strip() == month_label]

    if not month_rows:
        months = sorted({str(r.get("Month", "")) for r in rows})[-3:]
        print(f"❌ No {month_label} rows in financeManagers (latest months present: {', '.join(months)}).")
        return []

    today_data = []
    seen_managers = set()
    for r in month_rows:
        name = str(r.get("Finance Manager", "")).strip()
        store = str(r.get("Store", "")).strip()
        if not name:
            continue

        # One record per manager per month is what the feed promises; guard
        # anyway so a duplicate can never be compared against itself.
        if (name, store) in seen_managers:
            continue
        seen_managers.add((name, store))

        today_data.append({
            "Date": today_str,
            "Finance Manager": name,
            "Store": store,
            "ID": r.get("ID"),
            "Status": normalize_status(r.get("Status")),
            "Units": float(r.get("Units") or 0),
            "Points": int(float(r.get("Points") or 0)),
            "Back PVR": r.get("Back PVR"),
            "Power Ranking": r.get("Power Ranking"),
            "Source": DATA_SOURCE,
        })

    print(f"✅ {len(today_data)} managers read from SnowflakeConnect for {month_label}.")
    return today_data


def connect_ftp_robustly():
    for attempt in range(3):
        try:
            ftp = ftplib.FTP(timeout=60)
            ftp.connect(FTP_HOST, 21)
            ftp.login(FTP_USER, FTP_PASS)
            ftp.set_pasv(True)
            return ftp
        except Exception as e:
            if attempt < 2: time.sleep(10)
            else: raise e

def read_stored_report():
    """The stored report: a list of rows, [] when the file does not exist yet,
    or None when it could not be read (connection trouble).

    The distinction matters. A missing file is a fresh start and the run should
    proceed and seed it. A read failure is not: a refresh skips its work (a
    stale status column is the lesser harm), and a texting run aborts so a
    retry cron gets another go — texting against an unknown baseline would
    either text nobody or text the whole roster.
    """
    try:
        ftp = connect_ftp_robustly()
        ftp.cwd(TARGET_DIR)
        r = io.BytesIO()
        try:
            ftp.retrbinary(f"RETR {TARGET_FILENAME}", r.write)
        except ftplib.error_perm:
            ftp.quit()
            return []
        ftp.quit()
        return json.loads(r.getvalue().decode('utf-8'))
    except Exception as e:
        print(f"⚠️  Could not read the stored report: {e}")
        return None

def get_date_object(date_str):
    for fmt in ["%b %d, %Y", "%m/%d/%Y", "%Y-%m-%d", "%d-%b-%y", "%B %d, %Y"]:
        try: return datetime.strptime(date_str, fmt)
        except ValueError: continue
    return None

def fetch_managers_from_site():
    try:
        response = requests.get(f"{API_BASE}/managers").json()
        return {f"{m['first_name']} {m['last_name']}".strip().lower(): m for m in response if m.get('first_name')}
    except Exception:
        return {}

# First names the Pacesetter report and the Academy accounts disagree on.
# Each set is one person's name spelled every way it shows up, so "Johnathon
# Slone" on the report still lands on "John Slone" in Performance Pulse. Only
# consulted once the last names already match, so a nickname can never pull a
# row onto a different family.
NICKNAME_SETS = [
    {"john", "johnathon", "johnathan", "jonathan", "jon", "johnny", "jack"},
    {"michael", "mike", "mikey", "mick"},
    {"christopher", "chris", "kris", "topher"},
    {"william", "will", "bill", "billy", "willie"},
    {"robert", "rob", "bob", "bobby", "robbie"},
    {"richard", "rick", "rich", "dick", "ricky"},
    {"james", "jim", "jimmy", "jamie"},
    {"joseph", "joe", "joey"},
    {"daniel", "dan", "danny"},
    {"david", "dave", "davey"},
    {"thomas", "tom", "tommy"},
    {"matthew", "matt", "matty"},
    {"anthony", "tony"},
    {"nicholas", "nick", "nicolas", "nico"},
    {"zachary", "zach", "zack", "zak"},
    {"kenneth", "ken", "kenny"},
    {"stephen", "steven", "steve", "stevie"},
    {"benjamin", "ben", "benny"},
    {"samuel", "sam", "sammy"},
    {"alexander", "alex", "alexandro", "alejandro"},
    {"andrew", "andy", "drew"},
    {"charles", "charlie", "chuck", "chas"},
    {"jeffrey", "jeff", "geoff", "geoffrey"},
    {"timothy", "tim", "timmy"},
    {"gregory", "greg", "gregg"},
    {"patrick", "pat", "paddy"},
    {"ronald", "ron", "ronnie"},
    {"russell", "russ", "rusty"},
    {"vincent", "vince", "vinny"},
    {"edward", "ed", "eddie", "eddy"},
    {"phillip", "philip", "phil"},
    {"raymond", "ray"},
    {"lawrence", "larry"},
    {"douglas", "doug"},
    {"francis", "frank", "franklin", "frankie"},
    {"peter", "pete"},
    {"gerald", "jerry", "gerry"},
    {"terrence", "terrance", "terry"},
    {"mitchell", "mitch"},
    {"jesus", "chuy"},
    {"cameron", "cam"},
]


def normalize_person_name(raw):
    """Strips a name down to lowercase letters and single spaces.

    The report and the Academy accounts are both typed by hand, so the same
    person arrives as "JOSE PERALTA-JIMENEZ", "Jose Peralta Jimenez" and
    "José Peralta Jimenez". All three have to compare equal before any of the
    matching below can work.
    """
    name = unicodedata.normalize("NFKD", str(raw or ""))
    name = "".join(c for c in name if not unicodedata.combining(c))
    name = re.sub(r"[^a-zA-Z]+", " ", name.lower())
    return re.sub(r"\s+", " ", name).strip()


def first_names_agree(a, b):
    """Whether two first names are the same person's.

    Equal, the same nickname, or one a prefix of the other ("dan"/"daniel",
    "zach"/"zachary"). A bare initial counts too, since the report sometimes
    abbreviates. Every one of these is only ever asked once the last names
    already match.
    """
    if not a or not b:
        return False
    if a == b:
        return True
    if any(a in group and b in group for group in NICKNAME_SETS):
        return True

    short, long = (a, b) if len(a) <= len(b) else (b, a)
    if len(short) == 1:
        return long.startswith(short)
    return len(short) >= 3 and long.startswith(short)


def last_names_agree(a_parts, b_parts):
    """Whether two surnames are the same.

    Equal outright, or — for the compound surnames on this roster, where one
    source keeps both halves and the other keeps one — sharing a part.
    """
    a_last = " ".join(a_parts)
    b_last = " ".join(b_parts)
    if a_last == b_last:
        return True
    return bool(set(a_parts) & set(b_parts))


def find_db_manager(name, manager_db_map, report_label=None):
    """Find the Performance Pulse row for a name on the Pacesetter report.

    Matching runs strongest-rule-first — exact full name, then same surname
    with a first name that agrees — and a rule that lands on more than one
    person is thrown away rather than guessed at, so a status can never be
    written onto the wrong manager.
    """
    lookup = normalize_person_name(name)
    if not lookup:
        return {}

    by_normalized = {}
    for m in manager_db_map.values():
        key = normalize_person_name(f"{m.get('first_name', '')} {m.get('last_name', '')}")
        if key:
            by_normalized.setdefault(key, m)

    # 1. Same name, once the spelling noise is stripped out.
    if lookup in by_normalized:
        return by_normalized[lookup]

    parts = lookup.split()
    if len(parts) < 2:
        return {}

    # 2. Same surname and a first name that agrees. Collected rather than
    #    returned on the first hit, so two people who both fit are recognized
    #    as ambiguous instead of being resolved by dictionary order.
    candidates = []
    for db_name, m in by_normalized.items():
        db_parts = db_name.split()
        if len(db_parts) < 2:
            continue
        if first_names_agree(parts[0], db_parts[0]) and last_names_agree(parts[1:], db_parts[1:]):
            candidates.append((db_name, m))

    unique = {id(m): (db_name, m) for db_name, m in candidates}
    if len(unique) == 1:
        db_name, m = next(iter(unique.values()))
        print(f"   ↔ matched report '{report_label or name}' to {m.get('first_name')} "
              f"{m.get('last_name')} on the roster")
        return m
    if len(unique) > 1:
        others = ", ".join(sorted(db_name for db_name, _ in unique.values()))
        print(f"   ⚠️  '{report_label or name}' fits more than one person on the roster "
              f"({others}) — left unmatched rather than guessed")

    return {}


def record_activity_and_departures(today, today_data, manager_db_map):
    """Keeps each manager's deal count current, and takes off anyone who has
    stopped writing deals altogether.

    The unit count is the liveness signal: it climbs while somebody is working
    the desk and freezes the day they stop. When it has been frozen for
    DEPART_AFTER_DAYS the person is marked as having left — which stops their
    texts and drops them off the working roster.

    Two people are deliberately never auto-departed: anyone with no activity
    reading yet (a new hire, or the first run after this shipped — there is no
    frozen clock to judge, only an absent one), and anyone already departed.
    """
    by_report_name = {}
    for row in today_data:
        db_manager = find_db_manager(row["Finance Manager"], manager_db_map)
        if db_manager.get("id"):
            by_report_name[str(db_manager["id"])] = row

    # 1. Move the clock for anyone whose deal count changed today. The API only
    #    stamps a new activity date when the number actually differs, so a
    #    second run on the same day cannot fake activity.
    for db_id, row in by_report_name.items():
        try:
            requests.post(f"{API_BASE}/update", json={
                "id": db_id,
                "activity_units": int(row.get("Units") or 0),
            }, timeout=30)
        except Exception:
            pass

    # 2. Anyone whose clock has been frozen past the window comes off. Read
    #    against the roster as it was at the start of the run: a manager who
    #    wrote a deal today had their date stamped above and cannot be caught
    #    by this, because their stored date was current before it moved.
    departed = []
    for m in manager_db_map.values():
        if str(m.get("departed", 0)) in ("1", "True", "true"):
            continue

        last_activity = get_date_object(str(m.get("last_activity_on") or "").split(" ")[0])
        if not last_activity:
            continue
        if str(m.get("id")) in by_report_name:
            row = by_report_name[str(m["id"])]
            if int(row.get("Units") or 0) != int(m.get("last_units") or -1):
                continue  # wrote something today; the stamp above is what counts

        days_quiet = (today.replace(tzinfo=None) - last_activity).days
        if days_quiet < DEPART_AFTER_DAYS:
            continue

        name = f"{m.get('first_name', '')} {m.get('last_name', '')}".strip()
        try:
            requests.post(f"{API_BASE}/update", json={"id": m["id"], "departed": 1}, timeout=30)
            # Mark the copy this run is working from as well: the texting loop
            # below reads this same map, and somebody taken off the roster this
            # morning must not get a message this morning.
            m["departed"] = 1
            departed.append(f"{name} — {m.get('store') or 'no store'} ({days_quiet} days without a deal)")
        except Exception as e:
            print(f"⚠️  Could not take {name} off the roster: {e}")

    if departed:
        print(f"👋 {len(departed)} taken off the roster after {DEPART_AFTER_DAYS}+ days with no deals. "
              f"They stop receiving texts; reinstate on the dashboard if this is leave rather than a departure:")
        for label in departed:
            print(f"   - {label}")

    return departed


def sync_roster_from_academy():
    """Reconcile the tracker roster against Academy Finance Manager accounts.

    New hires are added, store/phone changes are pulled through, and anyone who
    has moved off the finance desk is removed. Everything downstream still reads
    the roster from the same /managers endpoint, so the status and texting logic
    is untouched.
    """
    try:
        result = requests.get(f"{API_BASE}/sync-roster", timeout=120).json()
    except Exception as e:
        print(f"⚠️  Roster sync failed, continuing with the existing roster: {e}")
        return

    if not result.get("success"):
        print(f"⚠️  Roster sync skipped: {result.get('error', 'unknown error')}")
        return

    added = result.get("added", [])
    deleted = result.get("deleted", [])
    updated = result.get("updated", [])
    needs_info = result.get("needs_info", [])
    needs_phone = result.get("needs_phone", [])

    print(f"✅ Roster synced — {len(added)} added, {len(updated)} updated, "
          f"{len(deleted)} removed, {result.get('academy_total', '?')} on the Academy roster.")

    for person in added:
        note = "" if person.get("phone") else "  (NO PHONE ON FILE — will not receive texts)"
        print(f"   + {person.get('name')} — {person.get('store')}{note}")
    for person in deleted:
        now = person.get("now") or "no role on file"
        print(f"   - {person.get('name')} — {person.get('store')} (now {now})")

    # Anyone whose Academy account is short a detail. These people stay on the
    # roster; somebody fills the gap in on the dashboard.
    if needs_info:
        print(f"⚠️  {len(needs_info)} on the roster are missing information — "
              f"fill it in on the Performance Pulse dashboard:")
        for person in needs_info:
            gaps = ", ".join(person.get("missing", []))
            print(f"   ? {person.get('name')} — {person.get('store') or 'no store'} (missing {gaps})")
    elif needs_phone:
        names = ", ".join(p.get("name", "?") for p in needs_phone)
        print(f"⚠️  Missing a cell number on their Academy account: {names}")

    # More people came off at once than one unattended run should delete. Print
    # exactly who, so the call to confirm can be made from this log alone.
    if result.get("delete_blocked"):
        pending = result.get("pending_removals", [])
        print(f"⚠️  {len(pending)} people are due to come off the roster — held back by the "
              f"safety cap, nothing deleted. Confirm on the dashboard, or re-run with ?force=1:")
        for person in pending:
            now = person.get("now") or "no role on file"
            print(f"   - {person.get('name')} — {person.get('store')} (now {now})")


# Who a finance manager is told to call when their tier slips: always the
# regional contact for their store. Fort Wayne is Nesta,
# Chicago / the northwest region is Michael, Lafayette is Chance. Indy and any
# store the lookup does not recognize go to Chance.
REGION_CONTACTS = {
    "fort_wayne": "Nesta",
    "chicago": "Michael",
    "lafayette": "Chance",
}
FALLBACK_REGION = "lafayette"


def region_for_store(store):
    name = str(store or "").strip().lower()
    if not name:
        return None
    name = name.replace("ft. wayne", "fort wayne").replace("ft wayne", "fort wayne")
    if "fort wayne" in name or re.match(r"^fw\b", name):
        return "fort_wayne"
    if "lafayette" in name or name.startswith("laf."):
        return "lafayette"
    if any(k in name for k in ("arlington", "gurnee", "kenosha", "schaumburg", "schaumbburg", "oakbrook", "oak brook")):
        return "chicago"
    return None


def support_contacts(*stores):
    """The regional contact for the first store that maps to a region."""
    region = next((r for r in map(region_for_store, stores) if r), FALLBACK_REGION)
    return REGION_CONTACTS[region]


def main():
    # ---> FORCE TIMEZONE TO INDIANA <---
    tz = ZoneInfo("America/Indiana/Indianapolis")
    today = datetime.now(tz)

    # 1. Reconcile the roster against the Academy accounts. This runs every day,
    #    including the 1st-9th when texts are paused, so the dashboard reflects
    #    new hires and role changes as soon as they happen rather than catching
    #    up on the 10th.
    sync_roster_from_academy()

    today_str = today.strftime("%b %d, %Y")

    # Read the stored report once, up front: it decides what kind of run this
    # is and later serves as the comparison baseline. Only this job ever writes
    # the file, so the early read stays good for the whole run.
    stored = read_stored_report()
    today_rows = [d for d in (stored or []) if d.get("Date") == today_str]
    today_texted = any(d.get("Texted") for d in today_rows)

    # Clock-based role (see TEXT_SEND_HOUR above). Whichever cron line this is,
    # the first run at or after the send time on a Monday–Saturday texts; a run
    # before that, on a Sunday, or after today's texts went out only refreshes.
    # A manual SKIP_TEXTS dispatch always takes the texting path: it is a
    # deliberate seed and must advance the baseline without sending.
    past_send_time = (today.hour, today.minute) >= (TEXT_SEND_HOUR, TEXT_SEND_MINUTE)
    text_day = today.weekday() <= 5  # Monday–Saturday; Sunday only refreshes
    sending_run = SKIP_TEXTS or (past_send_time and text_day and not today_texted)

    if sending_run:
        if stored is None:
            print(f"❌ {today:%H:%M} Indiana — texting run, but the stored report is unreadable. "
                  f"Aborting untouched so a retry run can take it.")
            sys.exit(1)
        print(f"ℹ️  {today:%H:%M} Indiana — {'seed run (SKIP_TEXTS)' if SKIP_TEXTS else 'texting run'}.")
    else:
        # The refresh does its work once a day. The first run to store today
        # wins; any later refresh — including one GitHub delayed past the
        # texting run — finds today already written and exits before it can
        # reset anybody's Sent checkbox.
        if stored is None:
            print(f"⏭️  {today:%H:%M} Indiana — skipping the refresh; the texting run will write the statuses.")
            return
        if today_rows:
            print(f"⏭️  {today:%H:%M} Indiana — {today_str} is already stored, nothing to refresh.")
            return
        print(f"ℹ️  {today:%H:%M} Indiana — first run of {today_str}, refreshing the statuses; "
              f"texts go out with the first run after {TEXT_SEND_HOUR}:{TEXT_SEND_MINUTE:02d}.")

    # Nobody is texted over the first nine days of a month: month-to-date
    # numbers are still too thin for a tier to mean anything, so a change
    # reads as the calendar turning over rather than as performance.
    #
    # That pause used to be a bare return, which took the status write down
    # with it and left the dashboard frozen for the first nine days of every
    # month. It only ever needed to hold the texts, so it now does just that
    # and the statuses keep refreshing underneath it.
    early_month = today.day <= 9
    if early_month:
        print("ℹ️  Day 1-9: refreshing the statuses, holding texts until the 10th.")

    # 2. Reset all 'Sent' checkboxes to unchecked for the new day
    try:
        requests.post(f"{API_BASE}/reset-sent")
        print("✅ Successfully reset all 'Sent' checkboxes for the new day.")
    except Exception as e:
        print(f"Failed to reset checkboxes: {e}")

    today_data = fetch_manager_month(today, today_str)

    if not today_data:
        print("❌ No standings to work from — nothing written, nobody texted.")
        return

    manager_db_map = fetch_managers_from_site()

    # Before anything is compared or sent: move each manager's activity clock
    # and take off anyone whose has been frozen past the window.
    record_activity_and_departures(today, today_data, manager_db_map)

    try:
        ftp = connect_ftp_robustly()
        ftp.cwd(TARGET_DIR)

        existing_data = stored or []

        # The baseline is the last day whose changes actually went out (its
        # rows carry the Texted stamp) — not simply the last stored day. A
        # refresh writes today's rows without the stamp, so however late GitHub
        # starts it, it cannot quietly become the baseline and swallow the
        # texts for the day's changes. Files from before the stamp existed
        # have no stamped days; fall back to the newest stored day, which is
        # exactly what this script compared against before.
        existing_dates = list(set([d.get("Date") for d in existing_data if d.get("Date") and d.get("Date") != today_str]))
        texted_dates = list(set([d.get("Date") for d in existing_data
                                 if d.get("Date") and d.get("Date") != today_str and d.get("Texted")]))
        if texted_dates:
            existing_dates = texted_dates

        filtered_data = []
        # True when the day we are comparing against belongs to an earlier
        # month. Statuses are cumulative within a month and reset with it, so a
        # cross-month comparison measures the calendar rolling over rather than
        # anyone's performance changing. Days 1-9 return early and write
        # nothing, so the first run of every month always lands here: on
        # 2026-04-10 it compared against 2026-03-31 and texted 29 of 62
        # managers, nearly all of them demotions.
        month_rollover = False
        # True when the day being compared against was written by the old
        # Looker/sheet feed. Its tiers and unit counts disagree with Snowflake's
        # on most of the roster, so the first Snowflake run would read as a
        # roster-wide status change and text nearly everyone. Seed silently
        # instead; the next run compares Snowflake against Snowflake.
        source_changeover = False
        if existing_dates:
            existing_dates.sort(key=lambda x: get_date_object(x) or datetime.min)
            previous_day_str = existing_dates[-1]
            filtered_data = [d for d in existing_data if d.get("Date") == previous_day_str]

            previous_day_obj = get_date_object(previous_day_str)
            if previous_day_obj and (previous_day_obj.year, previous_day_obj.month) != (today.year, today.month):
                month_rollover = True
                print(f"ℹ️  Baseline is {previous_day_str}, from a previous month. "
                      f"Seeding today's numbers without texting; comparisons resume tomorrow.")

            if filtered_data and not all(d.get("Source") == DATA_SOURCE for d in filtered_data):
                source_changeover = True
                print(f"ℹ️  Baseline {previous_day_str} came from the old report feed, not Snowflake. "
                      f"Seeding today's numbers without texting; comparisons resume tomorrow.")

        # Either way the comparison would be measuring something other than a
        # manager's performance, so today is a seed and nobody hears about it.
        hold_texts = month_rollover or source_changeover or early_month

        final_data = filtered_data + today_data

        manager_history = {}
        for entry in final_data:
            name = entry.get("Finance Manager", "").strip()
            if not name: continue
            if name not in manager_history: manager_history[name] = []

            d = get_date_object(entry['Date'])
            if d:
                entry['_date_obj'] = d
                manager_history[name].append(entry)

        try:
            twilio_client = Client(TWILIO_SID, TWILIO_TOKEN)
        except Exception as e:
            print(f"❌ Twilio client failed to initialize: {e}")
            twilio_client = None

        # Who the report reached and who it missed, so a name the report spells
        # differently is visible in the log rather than showing up as a silent
        # dash on the dashboard.
        matched_roster_ids = set()
        unmatched_report_names = []

        for name, history in manager_history.items():
            history.sort(key=lambda x: x['_date_obj'])
            if len(history) == 0: continue

            latest = history[-1]
            previous = history[-2] if len(history) > 1 else latest

            curr_status = latest['Status']
            prev_status = previous['Status']

            db_manager = find_db_manager(name, manager_db_map)
            phone = db_manager.get('phone_number')
            db_id = db_manager.get('id')

            # Two people who must never be texted, however their numbers moved:
            # anyone marked as having left the company, and anyone who replied
            # STOP. Their statuses are still written to the dashboard, so the
            # month reads correctly for whoever is looking at it — the message
            # is what stops, not the record. Checked here rather than at the
            # send call so the reason is logged once per person per run.
            has_left = str(db_manager.get('departed', 0)) in ('1', 'True', 'true')
            unsubscribed = str(db_manager.get('unsubscribed', 0)) in ('1', 'True', 'true')

            if db_id and latest.get('Date') == today_str:
                matched_roster_ids.add(str(db_id))
            elif not db_id and latest.get('Date') == today_str:
                unmatched_report_names.append(f"{name} — {latest.get('Store', 'no store')}")

            if db_id:
                try:
                    requests.post(f"{API_BASE}/update", json={
                        "id": db_id,
                        "yesterdays_status": prev_status,
                        "todays_status": curr_status
                    })
                except Exception:
                    pass

            if hold_texts and len(history) > 1 and curr_status != prev_status:
                reason = ("month rollover" if month_rollover else
                          "source changeover" if source_changeover else
                          "first nine days of the month")
                print(f"⏭️  [{reason}] not texting {name} ({prev_status} -> {curr_status})")

            if (has_left or unsubscribed) and len(history) > 1 and curr_status != prev_status:
                reason = "no longer with the company" if has_left else "unsubscribed"
                print(f"🔕 not texting {name} — {reason} ({prev_status} -> {curr_status})")

            if (not sending_run and not hold_texts and not has_left and not unsubscribed
                    and len(history) > 1 and curr_status != prev_status):
                print(f"📋 pending: {name} ({prev_status} -> {curr_status}) — the texting run will send it")

            if (sending_run and not hold_texts and not has_left and not unsubscribed
                    and len(history) > 1 and curr_status != prev_status
                    and phone and twilio_client):
                first_name = name.split()[0].title()
                p_stat = prev_status.upper()
                c_stat = curr_status.upper()
                contacts = support_contacts(latest.get('Store'), db_manager.get('store'))

                if p_stat == 'MENTOR' and c_stat == 'HITTER':
                    msg_body = f"Good morning {first_name},\n\nWe wanted to let you know that your status has moved from MENTOR to HITTER.\n\nNesta"
                elif p_stat == 'HITTER' and c_stat == 'BUILDER':
                    msg_body = f"Good morning {first_name},\n\nWe wanted to notify you that you have moved from HITTER to BUILDER. There is still time to improve this month. Please reach out to {contacts}. We would love to help you get back to HITTER.\n\nNesta"
                elif p_stat == 'BUILDER' and c_stat == 'UNDERPERFORMER':
                    msg_body = f"Good morning {first_name},\n\nWe wanted to notify you that your status has moved from BUILDER to UNDERPERFORMER. There is still time to improve your numbers this month. Please reach out to {contacts} for any support you need. We are here to help.\n\nNesta"
                elif p_stat == 'MENTOR' and c_stat == 'BUILDER':
                    msg_body = f"Good morning {first_name},\n\nWe wanted to notify you that your status has moved from MENTOR to BUILDER. There is still time to recover this month. Please reach out to {contacts} so we can help you get back on track.\n\nNesta"
                elif p_stat == 'MENTOR' and c_stat == 'UNDERPERFORMER':
                    msg_body = f"Good morning {first_name},\n\nWe wanted to notify you that your status has moved from MENTOR to UNDERPERFORMER. Please reach out to {contacts} so we can discuss how to support you in improving these numbers.\n\nNesta"
                elif p_stat == 'HITTER' and c_stat == 'UNDERPERFORMER':
                    msg_body = f"Good morning {first_name},\n\nWe wanted to notify you that your status has moved from HITTER to UNDERPERFORMER. There is still time to improve this month. Please reach out to {contacts} for any support you need.\n\nNesta"
                elif p_stat == 'BUILDER' and c_stat == 'HITTER':
                    msg_body = f"Good morning {first_name},\n\nCongratulations on the improvement. You have moved from BUILDER to HITTER. Keep up the good work and let's finish the month strong.\n\nNesta"
                elif p_stat == 'HITTER' and c_stat == 'MENTOR':
                    msg_body = f"Good morning {first_name},\n\nCongratulations on reaching MENTOR status. Thank you for setting a high standard. Keep up the excellent performance.\n\nNesta"
                elif p_stat == 'UNDERPERFORMER' and c_stat == 'BUILDER':
                    msg_body = f"Good morning {first_name},\n\nWe wanted to share that you have moved from UNDERPERFORMER to BUILDER. This is a solid improvement. Please reach out to {contacts} if you need any support reaching the next tier.\n\nNesta"
                elif p_stat == 'UNDERPERFORMER' and c_stat == 'HITTER':
                    msg_body = f"Good morning {first_name},\n\nWe wanted to notify you of a big improvement in your performance. You have moved directly from UNDERPERFORMER to HITTER. Excellent work, please keep this momentum going.\n\nNesta"
                elif p_stat == 'UNDERPERFORMER' and c_stat == 'MENTOR':
                    msg_body = f"Good morning {first_name},\n\nCongratulations on a highly significant improvement. You have moved from UNDERPERFORMER to MENTOR status. Thank you for your hard work and for setting the standard.\n\nNesta"
                elif p_stat == 'BUILDER' and c_stat == 'MENTOR':
                    msg_body = f"Good morning {first_name},\n\nCongratulations on a big improvement this month. You have moved directly from BUILDER to MENTOR status. Keep up the excellent work.\n\nNesta"
                else:
                    msg_body = f"Good morning {first_name},\n\nYour Pacesetter status has changed from {p_stat} to {c_stat}.\n\nNesta"

                # Append the link with a double newline for a break
                msg_body += "\n\nhttps://www.rohrmanacademy.com/pacesetter/"

                if SKIP_TEXTS:
                    print(f"⏭️  [SKIP_TEXTS] would have texted {first_name} at {phone} ({p_stat} -> {c_stat})")
                    continue

                try:
                    twilio_client.messages.create(body=msg_body, from_=TWILIO_FROM, to=phone)
                    print(f"✅ Text sent to {first_name} at {phone} ({p_stat} -> {c_stat})")

                    if db_id:
                        requests.post(f"{API_BASE}/update", json={
                            "id": db_id,
                            "message_sent": 1,
                            "message": msg_body
                        })
                        print(f"✅ Database message updated for {first_name}")

                except Exception as e:
                    print(f"❌ Error sending text or updating DB for {first_name}: {e}")

        # Two gaps worth seeing every morning: a report line nobody on the
        # roster answers to, and a roster person the report never mentioned.
        if unmatched_report_names:
            print(f"⚠️  {len(unmatched_report_names)} lines on today's report match nobody in "
                  f"Performance Pulse — their Academy account is not flagged Finance Manager:")
            for label in sorted(unmatched_report_names):
                print(f"   ? {label}")

        no_report = [m for m in manager_db_map.values() if str(m.get('id')) not in matched_roster_ids]
        if no_report:
            print(f"ℹ️  {len(no_report)} on the roster had no line on today's report, so their "
                  f"status is left as it stands:")
            for m in sorted(no_report, key=lambda x: (x.get('store') or '', x.get('last_name') or '')):
                print(f"   - {m.get('first_name')} {m.get('last_name')} — {m.get('store') or 'no store'}")

        # A texting run stamps today's rows: texts for today's changes have
        # been sent, or deliberately held (first nine days, month rollover,
        # source changeover, a manual seed) — either way today is now the
        # baseline the next texting run compares against. A refresh leaves the
        # stamp off, so a texting run GitHub drops entirely cannot lose a
        # change: the next texting run still compares against the last day
        # that was really texted and catches up.
        if sending_run:
            for item in today_data:
                item["Texted"] = 1

        for item in final_data:
            item.pop('_date_obj', None)

        ftp.storbinary(f"STOR {TARGET_FILENAME}", io.BytesIO(json.dumps(final_data, indent=4).encode('utf-8')))
        ftp.quit()
        print("✅ JSON file successfully updated and uploaded to FTP.")

    except Exception as e:
        print(f"❌ An error occurred during FTP process or logic: {e}")

if __name__ == "__main__":
    main()
