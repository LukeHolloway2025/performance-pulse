<?php
/**
 * Plugin Name: Finance Texts API
 * Description: Custom REST API for the Finance Manager tracker.
 * Version: 1.0
 */

if ( ! defined( 'ABSPATH' ) ) exit;

// Twilio API credentials live in twilio-config.php (gitignored) — copy
// twilio-config.example.php and fill in the real values on the server.
//
// Loaded defensively on purpose. This used to be a hard require_once, so
// uploading this file without its config sibling threw a fatal at plugin load
// and took the entire site down with it, not just this API. A missing config
// should cost you the Twilio calls, nothing else.
$finance_texts_config = __DIR__ . '/twilio-config.php';
if ( file_exists( $finance_texts_config ) ) {
    require_once $finance_texts_config;
}
unset( $finance_texts_config );

foreach ( array( 'TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN', 'TWILIO_PHONE_NUMBER' ) as $finance_texts_const ) {
    if ( ! defined( $finance_texts_const ) ) {
        define( $finance_texts_const, '' );
    }
}
unset( $finance_texts_const );

/**
 * Whether Twilio credentials are actually available, so the endpoints that
 * need them can return a clear message instead of firing off a doomed request.
 */
function finance_texts_has_twilio_config() {
    return '' !== TWILIO_ACCOUNT_SID && '' !== TWILIO_AUTH_TOKEN && '' !== TWILIO_PHONE_NUMBER;
}

add_action( 'rest_api_init', function () {
    register_rest_route( 'finance/v1', '/managers', array(
        'methods'  => 'GET',
        'callback' => 'get_finance_managers',
        'permission_callback' => '__return_true'
    ));

    register_rest_route( 'finance/v1', '/update', array(
        'methods'  => 'POST',
        'callback' => 'update_finance_manager',
        'permission_callback' => '__return_true'
    ));

    register_rest_route( 'finance/v1', '/sync', array(
        'methods'  => 'GET',
        'callback' => 'sync_finance_managers_from_json',
        'permission_callback' => '__return_true'
    ));

    register_rest_route( 'finance/v1', '/add', array(
        'methods'  => 'POST',
        'callback' => 'add_finance_manager',
        'permission_callback' => '__return_true'
    ));

    register_rest_route( 'finance/v1', '/delete/(?P<id>\d+)', array(
        'methods'  => 'DELETE',
        'callback' => 'delete_finance_manager',
        'permission_callback' => '__return_true'
    ));

    register_rest_route( 'finance/v1', '/reset-sent', array(
        'methods'  => 'POST',
        'callback' => 'reset_finance_sent_status',
        'permission_callback' => '__return_true'
    ));

    register_rest_route( 'finance/v1', '/twilio-webhook', array(
        'methods'  => 'POST',
        'callback' => 'handle_twilio_webhook',
        'permission_callback' => '__return_true'
    ));

    register_rest_route( 'finance/v1', '/sync-unsubscribers', array(
        'methods'  => 'GET',
        'callback' => 'sync_twilio_unsubscribers',
        'permission_callback' => '__return_true'
    ));

    // Pulls the Finance Manager roster straight from Academy user accounts so
    // new hires appear on their own and people who move off the desk drop off.
    register_rest_route( 'finance/v1', '/sync-roster', array(
        'methods'  => 'GET',
        'callback' => 'sync_finance_roster_from_academy',
        'permission_callback' => '__return_true'
    ));
});

function get_finance_managers() {
    global $wpdb;
    $table = 'wp_daily_finance_manager_texts';
    // So the departed flag is a real column before the dashboard reads it,
    // even on a site where the roster sync has not run since this shipped.
    finance_roster_ensure_schema();
    $results = $wpdb->get_results( "SELECT * FROM {$table} ORDER BY store ASC, last_name ASC", ARRAY_A );
    return rest_ensure_response( $results );
}

function update_finance_manager(WP_REST_Request $request) {
    global $wpdb;
    $table = 'wp_daily_finance_manager_texts';
    $params = $request->get_json_params();
    $id = intval($params['id']);

    if ( $id <= 0 ) {
        return rest_ensure_response( array( 'success' => false, 'error' => 'Missing the row id to update.' ) );
    }

    $data = array();

    if (isset($params['message_sent'])) {
        $data['message_sent'] = intval($params['message_sent']);
    }
    if (isset($params['yesterdays_status'])) {
        $data['yesterdays_status'] = sanitize_text_field($params['yesterdays_status']);
    }
    if (isset($params['todays_status'])) {
        $incoming = sanitize_text_field($params['todays_status']);
        $data['todays_status'] = $incoming;

        // Record the moment a tier actually moves, so the dashboard can say how
        // long somebody has been sitting where they are. Compared against what
        // is already stored rather than against the yesterdays_status posted
        // alongside it: the daily run writes both columns every morning, so the
        // stored value is the only one that reflects the last *change*.
        //
        // A first write has nothing to compare against — the stored value is
        // empty — and stamping that as a change would read as everybody moving
        // tier on the day this shipped. Left null instead; it fills in the
        // first time each person genuinely moves.
        finance_roster_ensure_schema();

        $stored = $wpdb->get_row( $wpdb->prepare(
            "SELECT todays_status FROM {$table} WHERE id = %d", $id ), ARRAY_A );

        if ( $stored ) {
            $was = trim( (string) $stored['todays_status'] );
            if ( '' !== $was && 0 !== strcasecmp( $was, $incoming ) ) {
                $data['previous_status']   = $was;
                $data['status_changed_on'] = current_time( 'mysql' );
            }
        }
    }
    // ---> NEW: Saves the actual message text
    if (isset($params['message'])) {
        $data['message'] = sanitize_textarea_field($params['message']);
    }

    // Today's deal count for this person. The clock only moves when the number
    // actually changes, so last_activity_on answers "when did this person last
    // write a deal" — which is the question the auto-departure asks. Compared
    // here rather than in the caller so two runs on the same day cannot stamp
    // a fresh activity date onto an unchanged count.
    if ( isset( $params['activity_units'] ) ) {
        finance_roster_ensure_schema();

        $units = (int) $params['activity_units'];
        $row   = $wpdb->get_row( $wpdb->prepare( "SELECT last_units FROM {$table} WHERE id = %d", $id ), ARRAY_A );

        if ( $row && ( null === $row['last_units'] || (int) $row['last_units'] !== $units ) ) {
            $data['last_units']       = $units;
            $data['last_activity_on'] = current_time( 'mysql' );
        }
    }

    // Left the company / came back. Stamping the date makes it possible to tell
    // a fresh departure from one that has been sitting for months.
    if ( isset( $params['departed'] ) ) {
        finance_roster_ensure_schema();
        $departed = (int) ( ! empty( $params['departed'] ) );
        $data['departed']    = $departed;
        $data['departed_on'] = $departed ? current_time( 'mysql' ) : null;
    }

    // Profile fields, filled in by hand on the dashboard when the Academy
    // account is missing them. Each one that actually changes is recorded in
    // manual_fields so the next roster sync leaves it alone instead of pulling
    // the blank Academy value back over the top of it.
    $profile_fields = array( 'first_name', 'last_name', 'phone_number', 'store', 'role' );
    $sent_profile   = false;
    foreach ( $profile_fields as $field ) {
        if ( isset( $params[ $field ] ) ) {
            $sent_profile = true;
            break;
        }
    }

    if ( $sent_profile ) {
        finance_roster_ensure_schema();

        $row = $wpdb->get_row( $wpdb->prepare( "SELECT * FROM {$table} WHERE id = %d", $id ), ARRAY_A );
        if ( ! $row ) {
            return rest_ensure_response( array( 'success' => false, 'error' => 'No such person on the roster.' ) );
        }

        $manual  = finance_roster_manual_fields( $row );
        $pinned  = false;

        foreach ( $profile_fields as $field ) {
            if ( ! isset( $params[ $field ] ) ) {
                continue;
            }

            $value = sanitize_text_field( $params[ $field ] );

            if ( 'phone_number' === $field && '' !== trim( $value ) ) {
                // Stored numbers are 1XXXXXXXXXX; accept whatever shape it was
                // typed in and normalize, rather than saving something Twilio
                // will silently fail on.
                $normalized = finance_roster_normalize_phone( $value );
                if ( '' === $normalized ) {
                    return rest_ensure_response( array(
                        'success' => false,
                        'error'   => 'That phone number needs 10 digits — check it and try again.',
                    ) );
                }
                $value = $normalized;
            } elseif ( 'phone_number' === $field ) {
                $value = '';
            }

            // Only a real change counts as a hand-edit. Re-saving the value
            // Academy already supplied should not freeze that field forever.
            if ( (string) $row[ $field ] === $value ) {
                continue;
            }

            $data[ $field ] = $value;
            if ( ! in_array( $field, $manual, true ) ) {
                $manual[] = $field;
                $pinned   = true;
            }
        }

        if ( $pinned ) {
            $data['manual_fields'] = implode( ',', $manual );
        }
    }

    if ( ! empty( $data ) ) {
        $wpdb->update($table, $data, array('id' => $id));
    }

    $fresh = $wpdb->get_row( $wpdb->prepare( "SELECT * FROM {$table} WHERE id = %d", $id ), ARRAY_A );

    return rest_ensure_response(array('success' => true, 'manager' => $fresh));
}

function sync_finance_managers_from_json() {
    global $wpdb;
    $table_name = 'wp_daily_finance_manager_texts';
    $json_path = '/home/academy/public_html/pacesetterNotifications/financeManagerNotifications.json';

    if (!file_exists($json_path)) return rest_ensure_response(array('error' => 'JSON file not found.'));
    $managers = json_decode(file_get_contents($json_path), true);
    if (!$managers) return rest_ensure_response(array('error' => 'Invalid JSON data.'));

    $updated_count = 0;
    foreach ($managers as $manager) {
        if (isset($manager['phone_number'])) {
            $wpdb->update(
                $table_name,
                array(
                    'yesterdays_status' => sanitize_text_field($manager['yesterdays_status']),
                    'todays_status'     => sanitize_text_field($manager['todays_status'])
                ),
                array('phone_number' => $manager['phone_number'])
            );
            $updated_count++;
        }
    }
    return rest_ensure_response(array('success' => true, 'updated_count' => $updated_count));
}

function add_finance_manager(WP_REST_Request $request) {
    global $wpdb;
    $table = 'wp_daily_finance_manager_texts';
    $params = $request->get_json_params();

    // Match the 1XXXXXXXXXX shape the rest of the table (and Twilio) uses
    // instead of storing whatever punctuation was typed in.
    $phone = finance_roster_normalize_phone($params['phone_number'] ?? '');
    if ('' === $phone) {
        $phone = sanitize_text_field($params['phone_number'] ?? '');
    }

    $wpdb->insert(
        $table,
        array(
            'first_name'   => sanitize_text_field($params['first_name']),
            'last_name'    => sanitize_text_field($params['last_name']),
            'phone_number' => $phone,
            'store'        => sanitize_text_field($params['store']),
            'role'         => sanitize_text_field($params['role'] ?? ''),
            'message_sent' => 0,
            'unsubscribed' => 0
        )
    );
    return rest_ensure_response(array('success' => true, 'id' => $wpdb->insert_id, 'phone_number' => $phone));
}

function delete_finance_manager(WP_REST_Request $request) {
    global $wpdb;
    $table = 'wp_daily_finance_manager_texts';
    $id = intval($request->get_param('id'));
    $wpdb->delete($table, array('id' => $id));
    return rest_ensure_response(array('success' => true));
}

function reset_finance_sent_status() {
    global $wpdb;
    $table = 'wp_daily_finance_manager_texts';
    $wpdb->query("UPDATE $table SET message_sent = 0");
    return rest_ensure_response(array('success' => true));
}

function handle_twilio_webhook(WP_REST_Request $request) {
    global $wpdb;
    $table = 'wp_daily_finance_manager_texts';

    // Twilio sends form-encoded POST data
    $from = sanitize_text_field($request->get_param('From') ?? '');
    $body = strtoupper(trim(sanitize_text_field($request->get_param('Body') ?? '')));

    if (empty($from)) {
        return rest_ensure_response(array('error' => 'Missing From number.'));
    }

    // Stored numbers are 1XXXXXXXXXX, so normalize the inbound number to the
    // same shape — stripping only a literal "+1" left a 10-digit value that
    // never matched a row, so opt-outs were silently dropped.
    $phone = finance_roster_normalize_phone($from);
    if ('' === $phone) {
        header('Content-Type: text/xml');
        echo '<Response></Response>';
        exit;
    }

    $stop_words = array('STOP', 'STOPALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT');
    $start_words = array('START', 'YES', 'UNSTOP');

    if (in_array($body, $stop_words)) {
        $wpdb->update($table, array('unsubscribed' => 1), array('phone_number' => $phone));
        // Return TwiML empty response
        header('Content-Type: text/xml');
        echo '<Response></Response>';
        exit;
    }

    if (in_array($body, $start_words)) {
        $wpdb->update($table, array('unsubscribed' => 0), array('phone_number' => $phone));
        header('Content-Type: text/xml');
        echo '<Response></Response>';
        exit;
    }

    // Not an opt-in/opt-out message, return empty TwiML
    header('Content-Type: text/xml');
    echo '<Response></Response>';
    exit;
}

function sync_twilio_unsubscribers() {
    global $wpdb;
    $table = 'wp_daily_finance_manager_texts';

    if ( ! finance_texts_has_twilio_config() ) {
        return rest_ensure_response( array(
            'success' => false,
            'updated' => 0,
            'error'   => 'Twilio credentials are not configured on this server (twilio-config.php).',
        ) );
    }

    // Fetch recent inbound messages to our Twilio number
    $url = 'https://api.twilio.com/2010-04-01/Accounts/' . TWILIO_ACCOUNT_SID
         . '/Messages.json?To=' . urlencode(TWILIO_PHONE_NUMBER)
         . '&PageSize=500';

    $ch = curl_init($url);
    curl_setopt($ch, CURLOPT_RETURNTRANSFER, true);
    curl_setopt($ch, CURLOPT_USERPWD, TWILIO_ACCOUNT_SID . ':' . TWILIO_AUTH_TOKEN);
    $response = curl_exec($ch);
    curl_close($ch);

    $data = json_decode($response, true);

    if (empty($data['messages'])) {
        return rest_ensure_response(array('success' => true, 'updated' => 0));
    }

    $stop_words  = array('STOP', 'STOPALL', 'UNSUBSCRIBE', 'CANCEL', 'END', 'QUIT');
    $start_words = array('START', 'YES', 'UNSTOP');

    // Messages come newest-first. We only care about the latest opt-in/out per phone.
    $phone_status = array();
    foreach ($data['messages'] as $msg) {
        $body = strtoupper(trim($msg['body'] ?? ''));
        $from = finance_roster_normalize_phone($msg['from'] ?? '');

        if (empty($from) || isset($phone_status[$from])) continue; // already have newest

        if (in_array($body, $stop_words)) {
            $phone_status[$from] = 1;
        } elseif (in_array($body, $start_words)) {
            $phone_status[$from] = 0;
        }
    }

    // Update database for matching phone numbers
    $updated = 0;
    foreach ($phone_status as $phone => $status) {
        $result = $wpdb->update($table, array('unsubscribed' => $status), array('phone_number' => $phone));
        if ($result) $updated++;
    }

    return rest_ensure_response(array('success' => true, 'updated' => $updated));
}
/* -------------------------------------------------------------------------
 * Academy roster sync
 *
 * The tracker table used to be maintained by hand, so a new Finance Manager
 * only started getting texts once somebody typed them into the dashboard, and
 * somebody who moved off the finance desk kept getting them. These helpers
 * pull the roster from the Academy user accounts instead, which is where a
 * role change actually gets recorded.
 * ---------------------------------------------------------------------- */

function finance_roster_table() {
    return 'wp_daily_finance_manager_texts';
}

/**
 * Adds the columns the roster sync needs. Safe to call on every run — each
 * ALTER is guarded by a column check, so it is a no-op once applied.
 *
 * wp_user_id is the important one: joining on the Academy user ID instead of
 * the name is what stops spelling drift (Jimenez vs Jiminez) from creating a
 * duplicate row and silently misrouting somebody's texts.
 */
function finance_roster_ensure_schema() {
    global $wpdb;
    static $added = null;
    if ( null !== $added ) {
        return $added;
    }

    $table = finance_roster_table();

    $existing = $wpdb->get_col( "SHOW COLUMNS FROM {$table}" );
    if ( empty( $existing ) ) {
        return array();
    }

    $wanted = array(
        'wp_user_id'     => "ADD COLUMN wp_user_id BIGINT(20) UNSIGNED NOT NULL DEFAULT 0",
        'unsubscribed'   => "ADD COLUMN unsubscribed TINYINT(1) NOT NULL DEFAULT 0",
        'academy_synced' => "ADD COLUMN academy_synced TINYINT(1) NOT NULL DEFAULT 0",
        'last_synced'    => "ADD COLUMN last_synced DATETIME NULL DEFAULT NULL",
        // Which fields were filled in by hand on the dashboard. Academy is the
        // source of truth for everything except these — once somebody types a
        // cell number in because the Academy account has none, the sync must
        // not overwrite it on the next run.
        'manual_fields'  => "ADD COLUMN manual_fields VARCHAR(255) NOT NULL DEFAULT ''",
        // Somebody who has left the company. Kept as a flag rather than a
        // deleted row: the texting job has to be able to see that this person
        // is not to be contacted, the history stays intact for anyone looking
        // back at the month, and a rehire is a click rather than a re-entry.
        // A departed row also survives the daily Academy sync, which would
        // otherwise re-add anyone whose account still reads Finance Manager.
        'departed'       => "ADD COLUMN departed TINYINT(1) NOT NULL DEFAULT 0",
        'departed_on'    => "ADD COLUMN departed_on DATETIME NULL DEFAULT NULL",
        // The last deal count read for this person, and the day it last moved.
        // A manager who is still here writes deals, so a unit count that has
        // not moved in a fortnight is the signal that somebody has gone —
        // see the auto-departure in scripts/manager_texts.py.
        'last_units'       => "ADD COLUMN last_units INT NULL DEFAULT NULL",
        'last_activity_on' => "ADD COLUMN last_activity_on DATETIME NULL DEFAULT NULL",
        // When this person's tier last actually moved, and what it moved from.
        // Nothing upstream records this: Snowflake reports one row per manager
        // per month, and the stored report history is only ever two days deep,
        // so a tier change leaves no trace once the next day overwrites it.
        // Stamped here, on the write that changes todays_status, which is the
        // only moment the old and new tier are both in hand.
        'status_changed_on' => "ADD COLUMN status_changed_on DATETIME NULL DEFAULT NULL",
        'previous_status'   => "ADD COLUMN previous_status VARCHAR(50) NOT NULL DEFAULT ''",
    );

    $added = array();
    foreach ( $wanted as $column => $clause ) {
        if ( ! in_array( $column, $existing, true ) ) {
            $wpdb->query( "ALTER TABLE {$table} {$clause}" );
            $added[] = $column;
        }
    }

    return $added;
}

/**
 * The field names on a row that were entered by hand and are therefore off
 * limits to the Academy sync.
 */
function finance_roster_manual_fields( $row ) {
    $raw    = isset( $row['manual_fields'] ) ? (string) $row['manual_fields'] : '';
    $fields = array();

    foreach ( explode( ',', $raw ) as $field ) {
        $field = trim( $field );
        if ( '' !== $field ) {
            $fields[] = $field;
        }
    }

    return $fields;
}

/**
 * Normalizes any phone shape into the 1XXXXXXXXXX form the table already uses
 * (that is what the existing rows look like, and what Twilio is being handed
 * today). Returns '' when there aren't 10 usable digits.
 */
function finance_roster_normalize_phone( $raw ) {
    $digits = preg_replace( '/\D/', '', (string) $raw );

    if ( strlen( $digits ) > 10 ) {
        $digits = substr( $digits, -10 );
    }
    if ( strlen( $digits ) !== 10 ) {
        return '';
    }

    return '1' . $digits;
}

/**
 * Maps whatever an Academy account has in store_name_1 ("Lafayette Hyundai",
 * "Fort Wayne Kia") onto the short labels this dashboard filters on
 * ("Laf. Hyundai", "FW KIA"). Mirrors the map the Elevate plugin already uses,
 * except FW Nissan and FW Infiniti collapse into the single store this
 * tracker knows about.
 */
function finance_roster_store_map() {
    return array(
        'Arlington Acura'      => array( array( 'arlington', 'acura' ) ),
        'Arlington Lexus'      => array( array( 'arlington', 'lexus' ) ),
        'Arlington Nissan'     => array( array( 'arlington', 'nissan' ) ),
        'Gurnee Hyundai'       => array( array( 'gurnee', 'hyundai' ) ),
        'Gurnee VW'            => array( array( 'gurnee', 'vw' ) ),
        'Kenosha Nissan'       => array( array( 'kenosha', 'nissan' ) ),
        'Schaumburg Ford'      => array( array( 'schaumburg', 'ford' ) ),
        'Schaumburg Honda'     => array( array( 'schaumburg', 'honda' ) ),
        'Schaumburg KIA'       => array( array( 'schaumburg', 'kia' ), array( 'schaumbburg', 'kia' ) ),
        'Oakbrook Toyota'      => array( array( 'oakbrook', 'toyota' ) ),
        'FW Nissan / Infiniti' => array(
            array( 'fort wayne', 'nissan' ), array( 'fw', 'nissan' ),
            array( 'fort wayne', 'infiniti' ), array( 'fw', 'infiniti' ),
        ),
        'FW Lexus'             => array( array( 'fort wayne', 'lexus' ), array( 'fw', 'lexus' ) ),
        'FW Toyota'            => array( array( 'fort wayne', 'toyota' ), array( 'fw', 'toyota' ) ),
        'FW KIA'               => array( array( 'fort wayne', 'kia' ), array( 'fw', 'kia' ) ),
        'Indy Honda'           => array( array( 'indy', 'honda' ) ),
        'Indy Hyundai'         => array( array( 'indy', 'hyundai' ) ),
        'Laf. Honda'           => array( array( 'lafayette', 'honda' ), array( 'laf.', 'honda' ) ),
        'Laf. Hyundai'         => array( array( 'lafayette', 'hyundai' ), array( 'laf.', 'hyundai' ) ),
        'Laf. Toyota'          => array( array( 'lafayette', 'toyota' ), array( 'laf.', 'toyota' ) ),
        'Laf. KIA'             => array( array( 'lafayette', 'kia' ), array( 'laf.', 'kia' ) ),
    );
}

/**
 * Whether a store value is one of the stores this dashboard actually filters
 * on. Anything else — blank, or a spelling the map does not recognize — is a
 * gap somebody has to fill in by hand.
 */
function finance_roster_store_is_known( $store ) {
    // Judged on the folded spelling, not the literal text: a row still holding
    // "GURNEE VOLKSWAGEN" is the Gurnee VW row and is not missing its store.
    $canonical = finance_roster_canonical_store( $store );
    return '' !== $canonical && array_key_exists( $canonical, finance_roster_store_map() );
}

function finance_roster_canonical_store( $raw ) {
    $name = trim( strtolower( (string) $raw ) );
    if ( '' === $name ) {
        return '';
    }

    // Academy accounts spell these inconsistently — "GURNEE VOLKSWAGEN" was
    // landing unmapped for four people. Fold the variants first so the keyword
    // sets below stay short.
    $name = str_replace(
        array( 'volkswagen', 'ft. wayne', 'ft wayne', 'infinity' ),
        array( 'vw',         'fort wayne', 'fort wayne', 'infiniti' ),
        $name
    );

    foreach ( finance_roster_store_map() as $canonical => $keyword_sets ) {
        foreach ( $keyword_sets as $keywords ) {
            $matched = true;
            foreach ( $keywords as $keyword ) {
                if ( strpos( $name, $keyword ) === false ) {
                    $matched = false;
                    break;
                }
            }
            if ( $matched ) {
                return $canonical;
            }
        }
    }

    // Unrecognized store: keep the raw value so it is visible in the dashboard
    // rather than silently blanked.
    return trim( (string) $raw );
}

function finance_roster_normalize_name( $first, $last ) {
    $name = strtolower( trim( $first . ' ' . $last ) );
    $name = preg_replace( '/[^a-z ]/', '', $name );
    return preg_replace( '/\s+/', ' ', trim( $name ) );
}

/**
 * Whether a job title — a role slug, a role display name, or the value of the
 * custom_field_user_role profile field — means "Finance Manager".
 *
 * "financ" so both "finance" and "financial" match; requiring "manager" too,
 * and rejecting "director" outright, keeps a Finance Director off the roster.
 */
function finance_roster_value_says_manager( $value ) {
    if ( is_array( $value ) ) {
        $value = implode( ' ', $value );
    }

    $haystack = strtolower( (string) $value );
    $haystack = str_replace( array( '_', '-' ), ' ', $haystack );

    if ( strpos( $haystack, 'director' ) !== false ) {
        return false;
    }

    return strpos( $haystack, 'financ' ) !== false && strpos( $haystack, 'manager' ) !== false;
}

/**
 * The WordPress role slug(s) that mean "Finance Manager".
 *
 * Matching on the slug AND the display name keeps it working if the role was
 * registered as finance_manager, finance-manager, or something close to it.
 */
function finance_roster_manager_role_slugs() {
    $slugs = array();

    if ( ! function_exists( 'wp_roles' ) ) {
        return $slugs;
    }

    foreach ( wp_roles()->roles as $slug => $role ) {
        if ( finance_roster_value_says_manager( $slug . ' ' . ( isset( $role['name'] ) ? $role['name'] : '' ) ) ) {
            $slugs[] = $slug;
        }
    }

    return $slugs;
}

/**
 * The display name registered for a role slug, for matching "Finance Manager"
 * against roles whose slug is less obvious than finance_manager.
 */
function finance_roster_role_display_name( $slug ) {
    if ( ! function_exists( 'wp_roles' ) ) {
        return '';
    }

    $roles = wp_roles()->roles;

    return isset( $roles[ $slug ]['name'] ) ? (string) $roles[ $slug ]['name'] : '';
}

/**
 * Roles that describe what kind of account somebody has, not what they do for a
 * living. Someone holding only these has no job title recorded in WordPress, so
 * their profile field is the only thing left to read.
 */
function finance_roster_generic_role_slugs() {
    return array(
        'subscriber', 'contributor', 'author', 'editor', 'administrator',
        'customer', 'shop_manager', 'wpseo_manager', 'wpseo_editor',
    );
}

/**
 * Reads one account's job title and decides whether they are a Finance Manager
 * *right now*.
 *
 * The WordPress role wins whenever it says anything about the job. That is the
 * field somebody actually edits when a manager moves to another desk, so it is
 * the only one that can be trusted to reflect a change. custom_field_user_role
 * is written once at registration and then goes stale — a manager who moved to
 * sales still has "finance_manager" sitting in it — so it is consulted only for
 * accounts whose role carries no job title at all. Those are the older accounts
 * that never had a real role assigned, and reading them is what keeps those
 * people on the roster instead of silently dropping them.
 */
function finance_roster_job_title( $user ) {
    $meta_role = maybe_unserialize( get_user_meta( $user->ID, 'custom_field_user_role', true ) );
    $meta_role = is_array( $meta_role ) ? implode( ' ', $meta_role ) : (string) $meta_role;

    $job_roles = array_values( array_diff( (array) $user->roles, finance_roster_generic_role_slugs() ) );

    if ( ! empty( $job_roles ) ) {
        $is_manager = false;
        foreach ( $job_roles as $slug ) {
            if ( finance_roster_value_says_manager( $slug )
                || finance_roster_value_says_manager( finance_roster_role_display_name( $slug ) ) ) {
                $is_manager = true;
                break;
            }
        }

        return array(
            'is_manager' => $is_manager,
            'source'     => 'role',
            'job_role'   => implode( ', ', $job_roles ),
            'meta_role'  => $meta_role,
        );
    }

    return array(
        'is_manager' => finance_roster_value_says_manager( $meta_role ),
        'source'     => 'meta',
        'job_role'   => '',
        'meta_role'  => $meta_role,
    );
}

/**
 * Whatever an account's job title reads as today, for explaining why somebody
 * is coming off the roster.
 */
function finance_roster_current_job_label( $user_id ) {
    $user_id = (int) $user_id;
    if ( $user_id <= 0 ) {
        return '';
    }

    $user = get_userdata( $user_id );
    if ( ! $user ) {
        return 'Academy account gone';
    }

    $title = finance_roster_job_title( $user );
    $label = 'role' === $title['source'] ? $title['job_role'] : $title['meta_role'];

    return '' !== trim( $label ) ? $label : 'no role on file';
}

/**
 * Every Academy account that reads as a Finance Manager today, as user ID =>
 * the job-title read that put them there.
 *
 * Gathered in two passes on purpose. The first builds a candidate list from
 * either signal, so nobody is missed. The second re-reads each candidate under
 * the authority rule in finance_roster_job_title(), which is what drops the
 * managers who have since moved to another desk but still carry a stale
 * finance_manager in their profile field.
 */
function finance_roster_academy_user_ids( &$moved_on = null ) {
    global $wpdb;

    $moved_on   = array();
    $candidates = array();

    $slugs = finance_roster_manager_role_slugs();
    if ( ! empty( $slugs ) ) {
        $ids = get_users( array(
            'role__in' => $slugs,
            'number'   => -1,
            'fields'   => 'ID',
            'orderby'  => 'ID',
        ) );
        foreach ( $ids as $id ) {
            $candidates[ (int) $id ] = true;
        }
    }

    $meta_rows = $wpdb->get_results( $wpdb->prepare(
        "SELECT user_id, meta_value FROM {$wpdb->usermeta} WHERE meta_key = %s",
        'custom_field_user_role'
    ) );
    foreach ( (array) $meta_rows as $meta_row ) {
        if ( finance_roster_value_says_manager( maybe_unserialize( $meta_row->meta_value ) ) ) {
            $candidates[ (int) $meta_row->user_id ] = true;
        }
    }

    $confirmed = array();
    foreach ( array_keys( $candidates ) as $id ) {
        $user = get_userdata( $id );
        if ( ! $user ) {
            continue;
        }

        $title = finance_roster_job_title( $user );

        if ( $title['is_manager'] ) {
            $confirmed[ (int) $id ] = $title;
            continue;
        }

        // Their profile field still says Finance Manager but their role does
        // not. This is the role-changer the old union kept on the roster.
        $moved_on[] = array(
            'wp_user_id' => (int) $id,
            'name'       => trim( $user->display_name ),
            'now'        => $title['job_role'],
        );
    }

    ksort( $confirmed );

    return $confirmed;
}

/**
 * The fields a person is missing before the daily run can treat them as a
 * complete record. Anything listed here shows up on the dashboard for somebody
 * to fill in by hand.
 */
function finance_roster_missing_fields( $values ) {
    $missing = array();

    $first = trim( (string) ( isset( $values['first_name'] ) ? $values['first_name'] : '' ) );
    $last  = trim( (string) ( isset( $values['last_name'] ) ? $values['last_name'] : '' ) );
    if ( '' === $first || '' === $last ) {
        $missing[] = 'name';
    }

    if ( '' === finance_roster_normalize_phone( isset( $values['phone_number'] ) ? $values['phone_number'] : '' ) ) {
        $missing[] = 'phone';
    }

    if ( ! finance_roster_store_is_known( isset( $values['store'] ) ? $values['store'] : '' ) ) {
        $missing[] = 'store';
    }

    if ( '' === trim( (string) ( isset( $values['role'] ) ? $values['role'] : '' ) ) ) {
        $missing[] = 'role';
    }

    return $missing;
}

/**
 * Every Academy account that currently reads as a Finance Manager.
 *
 * Because this reads the account rather than the Pacesetter report, it includes
 * managers who happen to have zero deals this month — the report only lists
 * people who produced, so it can never be used to tell who has left.
 *
 * Nobody is dropped for having an incomplete account. An account with no cell
 * number, no store, or no name still comes back, with the gaps left blank, so
 * the person lands on the dashboard flagged for somebody to fill in rather than
 * disappearing without a trace.
 */
function finance_roster_academy_managers( &$moved_on = null ) {
    $sources = finance_roster_academy_user_ids( $moved_on );
    if ( empty( $sources ) ) {
        return array();
    }

    $managers = array();
    foreach ( $sources as $user_id => $title ) {
        $user = get_userdata( $user_id );
        if ( ! $user ) {
            continue;
        }

        $first = trim( (string) get_user_meta( $user_id, 'first_name', true ) );
        $last  = trim( (string) get_user_meta( $user_id, 'last_name', true ) );

        // Fall back to splitting the display name for accounts where the
        // first/last meta was never filled in.
        if ( '' === $first && '' === $last && $user->display_name ) {
            $parts = preg_split( '/\s+/', trim( $user->display_name ) );
            $first = trim( (string) array_shift( $parts ) );
            $last  = trim( implode( ' ', $parts ) );
        }

        // No name at all. This used to be a `continue`, which meant the account
        // was invisible and so could never be corrected; use the login as a
        // stand-in label instead and let it show up as needing a name.
        if ( '' === $first . $last ) {
            $first = trim( (string) strstr( $user->user_login . '@', '@', true ) );
        }

        // store_name is the canonical key but is usually empty on this site,
        // so store_name_1 is the real source.
        $store_raw = (string) get_user_meta( $user_id, 'store_name', true );
        if ( '' === $store_raw ) {
            $store_raw = (string) get_user_meta( $user_id, 'store_name_1', true );
        }

        // Cell number lives in cell_phone; a couple of other keys are checked
        // so an account that stored it elsewhere still gets texts.
        $phone = '';
        foreach ( array( 'cell_phone', 'phone', 'billing_phone', 'mobile_phone' ) as $key ) {
            $phone = finance_roster_normalize_phone( get_user_meta( $user_id, $key, true ) );
            if ( '' !== $phone ) {
                break;
            }
        }

        $managers[ $user_id ] = array(
            'wp_user_id'   => $user_id,
            'first_name'   => $first,
            'last_name'    => $last,
            'phone_number' => $phone,
            'store'        => finance_roster_canonical_store( $store_raw ),
            'store_raw'    => $store_raw,
            'email'        => $user->user_email,
            'source'       => $title['source'],
            'job_role'     => $title['job_role'],
            'meta_role'    => $title['meta_role'],
        );
    }

    return $managers;
}

/**
 * Reconciles the tracker table against the Academy roster.
 *
 * Query params:
 *   dry_run=1  report what would change without touching the table
 *   force=1    carry out the deletions even if they trip the safety cap
 *
 * Rows are matched to an account by wp_user_id, then phone, then name. A row
 * that has never matched an Academy account (academy_synced = 0) is treated as
 * hand-entered and is never auto-deleted.
 */
function sync_finance_roster_from_academy( WP_REST_Request $request ) {
    global $wpdb;

    $table   = finance_roster_table();
    $dry_run = (bool) $request->get_param( 'dry_run' );
    $force   = (bool) $request->get_param( 'force' );

    $schema_added = $dry_run ? array() : finance_roster_ensure_schema();

    $moved_on = array();
    $academy  = finance_roster_academy_managers( $moved_on );
    if ( empty( $academy ) ) {
        // Nothing matched. Bail out loudly instead of reading this as "every
        // Finance Manager has left" and deleting the whole roster.
        return rest_ensure_response( array(
            'success' => false,
            'error'   => 'No Academy accounts read as a Finance Manager, by role or by profile field. Roster left untouched.',
            'hint'    => 'Matched role slugs: ' . ( implode( ', ', finance_roster_manager_role_slugs() ) ?: 'none' ),
        ) );
    }

    $rows = $wpdb->get_results( "SELECT * FROM {$table}", ARRAY_A );
    $rows = is_array( $rows ) ? $rows : array();

    // Index the existing table three ways so a row can be recognized even if
    // one of the three identifiers has drifted.
    $by_user_id = array();
    $by_phone   = array();
    $by_name    = array();
    foreach ( $rows as $row ) {
        $uid = isset( $row['wp_user_id'] ) ? (int) $row['wp_user_id'] : 0;
        if ( $uid > 0 ) {
            $by_user_id[ $uid ] = $row;
        }
        $phone = finance_roster_normalize_phone( $row['phone_number'] );
        if ( '' !== $phone && ! isset( $by_phone[ $phone ] ) ) {
            $by_phone[ $phone ] = $row;
        }
        $name = finance_roster_normalize_name( $row['first_name'], $row['last_name'] );
        if ( '' !== $name && ! isset( $by_name[ $name ] ) ) {
            $by_name[ $name ] = $row;
        }
    }

    $now         = current_time( 'mysql' );
    $added       = array();
    $updated     = array();
    $needs_info  = array();
    $needs_phone = array();
    $matched_ids = array();
    $meta_only   = array();
    // People held off the roster by hand because they have left. Reported so a
    // departure that was recorded by mistake is visible rather than silent.
    $departed_kept = array();

    foreach ( $academy as $user_id => $person ) {
        $name  = finance_roster_normalize_name( $person['first_name'], $person['last_name'] );
        $phone = $person['phone_number'];
        $label = trim( $person['first_name'] . ' ' . $person['last_name'] );

        if ( 'meta' === $person['source'] ) {
            $meta_only[] = array( 'name' => $label, 'store' => $person['store'], 'wp_user_id' => $user_id );
        }

        $existing = null;
        if ( isset( $by_user_id[ $user_id ] ) ) {
            $existing = $by_user_id[ $user_id ];
        } elseif ( '' !== $phone && isset( $by_phone[ $phone ] ) ) {
            $existing = $by_phone[ $phone ];
        } elseif ( '' !== $name && isset( $by_name[ $name ] ) ) {
            $existing = $by_name[ $name ];
        }

        if ( $existing ) {
            $matched_ids[] = (int) $existing['id'];

            // Marked as having left the company. Their Academy account may
            // well still say Finance Manager — accounts are rarely closed the
            // day somebody walks out — so the sync must not undo the call a
            // person made here. Left untouched, and left off needs_info: a
            // departed row does not need anybody to fill anything in.
            if ( 1 === (int) ( $existing['departed'] ?? 0 ) ) {
                $departed_kept[] = trim( $existing['first_name'] . ' ' . $existing['last_name'] );
                continue;
            }

            // Anything filled in by hand on the dashboard belongs to whoever
            // typed it. Academy is the source of truth for every other field,
            // but it does not get to undo a correction.
            $manual = finance_roster_manual_fields( $existing );

            // Only write back the fields Academy owns, and only when they have
            // actually changed — the status, sent flag, and message columns
            // belong to the daily text run and are never touched here. A blank
            // value on the Academy account never overwrites a filled-in one.
            $changes = array();
            if ( (int) ( $existing['wp_user_id'] ?? 0 ) !== $user_id ) {
                $changes['wp_user_id'] = $user_id;
            }
            foreach ( array( 'first_name', 'last_name', 'store' ) as $field ) {
                if ( in_array( $field, $manual, true ) ) {
                    continue;
                }
                if ( '' !== $person[ $field ] && (string) $existing[ $field ] !== $person[ $field ] ) {
                    $changes[ $field ] = $person[ $field ];
                }
            }
            if ( ! in_array( 'phone_number', $manual, true )
                && '' !== $phone
                && finance_roster_normalize_phone( $existing['phone_number'] ) !== $phone ) {
                $changes['phone_number'] = $phone;
            }
            if ( ! in_array( 'role', $manual, true ) && 'Finance Manager' !== $existing['role'] ) {
                $changes['role'] = 'Finance Manager';
            }
            if ( 1 !== (int) ( $existing['academy_synced'] ?? 0 ) ) {
                $changes['academy_synced'] = 1;
            }

            if ( ! empty( $changes ) ) {
                $updated[] = array(
                    'id'      => (int) $existing['id'],
                    'name'    => $label,
                    'changes' => $changes,
                );
            }

            // Gaps are judged against the row as it will stand after this sync,
            // so a number somebody already typed in is not reported as missing
            // every single morning.
            $effective = array_merge( $existing, $changes );
            $gaps      = finance_roster_missing_fields( $effective );
            if ( ! empty( $gaps ) ) {
                $needs_info[] = array(
                    'id'         => (int) $existing['id'],
                    'wp_user_id' => $user_id,
                    'name'       => trim( $effective['first_name'] . ' ' . $effective['last_name'] ),
                    'store'      => $effective['store'],
                    'missing'    => $gaps,
                );
            }

            if ( ! $dry_run ) {
                $changes['last_synced'] = $now;
                $wpdb->update( $table, $changes, array( 'id' => (int) $existing['id'] ) );
            }
            continue;
        }

        // Nobody in the table corresponds to this account — a new hire.
        $added[] = array(
            'name'       => $label,
            'store'      => $person['store'],
            'phone'      => $phone,
            'wp_user_id' => $user_id,
        );

        $new_row = array(
            'wp_user_id'        => $user_id,
            'first_name'        => $person['first_name'],
            'last_name'         => $person['last_name'],
            'phone_number'      => $phone,
            'store'             => $person['store'],
            'role'              => 'Finance Manager',
            'message'           => '',
            'yesterdays_status' => '',
            'todays_status'     => '',
            'message_sent'      => 0,
            'unsubscribed'      => 0,
            'academy_synced'    => 1,
            'manual_fields'     => '',
            'last_synced'       => $now,
        );

        $new_id = 0;
        if ( ! $dry_run ) {
            $wpdb->insert( $table, $new_row );
            $new_id        = (int) $wpdb->insert_id;
            $matched_ids[] = $new_id;
        }

        $gaps = finance_roster_missing_fields( $new_row );
        if ( ! empty( $gaps ) ) {
            $needs_info[] = array(
                'id'         => $new_id,
                'wp_user_id' => $user_id,
                'name'       => $label,
                'store'      => $person['store'],
                'missing'    => $gaps,
            );
        }
    }

    // Anything previously synced from Academy that no longer holds the Finance
    // Manager role has changed jobs and comes off the roster. Hand-entered rows
    // that never matched an account are left alone.
    $matched_lookup = array_flip( $matched_ids );
    $to_delete      = array();
    foreach ( $rows as $row ) {
        $id = (int) $row['id'];
        if ( isset( $matched_lookup[ $id ] ) ) {
            continue;
        }
        if ( 1 !== (int) ( $row['academy_synced'] ?? 0 ) ) {
            continue;
        }
        $to_delete[] = array(
            'id'    => $id,
            'name'  => trim( $row['first_name'] . ' ' . $row['last_name'] ),
            'store' => $row['store'],
            // What their Academy account says they do now, so a removal can be
            // sanity-checked without opening WordPress.
            'now'   => finance_roster_current_job_label( $row['wp_user_id'] ?? 0 ),
        );
    }

    // Guard rail: a bad role read should not be able to empty the roster in one
    // run. Anything past this threshold needs a human to confirm with force=1 —
    // but the list is still reported, so the confirmation is an informed one
    // rather than a blind re-run.
    $cap     = max( 5, (int) floor( count( $rows ) * 0.25 ) );
    $blocked = count( $to_delete ) > $cap && ! $force;

    $deleted = array();
    if ( ! $blocked ) {
        foreach ( $to_delete as $row ) {
            $deleted[] = $row;
            if ( ! $dry_run ) {
                $wpdb->delete( $table, array( 'id' => $row['id'] ) );
            }
        }
    }

    // Rows that were typed in by hand and match no current Academy Finance
    // Manager. They are never auto-deleted — a genuinely hand-added person with
    // no Academy account has to survive the sync — but they are also where
    // every stale leftover collects: the predecessor still sitting against a
    // desk somebody else now works, and anyone who moved on before the sync
    // existed. Reported in full so they can be cleared deliberately.
    $unmatched_manual = array();
    foreach ( $rows as $row ) {
        $id = (int) $row['id'];
        if ( isset( $matched_lookup[ $id ] ) ) {
            continue;
        }
        if ( 1 === (int) ( $row['academy_synced'] ?? 0 ) ) {
            continue;
        }
        $unmatched_manual[] = array(
            'id'    => $id,
            'name'  => trim( $row['first_name'] . ' ' . $row['last_name'] ),
            'store' => $row['store'],
            'phone' => $row['phone_number'],
        );
    }

    // needs_phone is the subset of needs_info the nightly script cares about:
    // no cell number means no text, whatever else is or is not filled in.
    foreach ( $needs_info as $entry ) {
        if ( in_array( 'phone', $entry['missing'], true ) ) {
            $needs_phone[] = array(
                'name'       => $entry['name'],
                'store'      => $entry['store'],
                'wp_user_id' => $entry['wp_user_id'],
            );
        }
    }

    return rest_ensure_response( array(
        'success'          => true,
        'dry_run'          => $dry_run,
        'academy_total'    => count( $academy ),
        'role_slugs'       => finance_roster_manager_role_slugs(),
        'roster_before'    => count( $rows ),
        'added'            => $added,
        'updated'          => $updated,
        'deleted'          => $deleted,
        'pending_removals' => $blocked ? $to_delete : array(),
        'moved_on'         => $moved_on,
        'departed_kept'    => $departed_kept,
        'needs_info'       => $needs_info,
        'needs_phone'      => $needs_phone,
        'meta_only'        => $meta_only,
        'unmatched_manual' => $unmatched_manual,
        'schema_added'     => $schema_added,
        'delete_blocked'   => $blocked,
        'delete_cap'       => $cap,
        'message'          => $blocked
            ? sprintf(
                '%d people are due to come off the roster, more than the %d-row safety cap allows in one run. Review the list, then re-run with force=1 to remove them.',
                count( $to_delete ),
                $cap
            )
            : 'Roster synced.',
    ) );
}
