<?php
/**
 * Plugin Name: Finance Texts API
 * Description: Custom REST API for the Finance Manager tracker.
 * Version: 1.0
 */

if ( ! defined( 'ABSPATH' ) ) exit;

// Twilio API credentials live in twilio-config.php (gitignored) — copy
// twilio-config.example.php and fill in the real values on the server.
require_once __DIR__ . '/twilio-config.php';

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
});

function get_finance_managers() {
    global $wpdb;
    $table = 'wp_daily_finance_manager_texts';
    $results = $wpdb->get_results( "SELECT * FROM {$table} ORDER BY store ASC, last_name ASC", ARRAY_A );
    return rest_ensure_response( $results );
}

function update_finance_manager(WP_REST_Request $request) {
    global $wpdb;
    $table = 'wp_daily_finance_manager_texts';
    $params = $request->get_json_params();
    $id = intval($params['id']);
    
    $data = array();
    
    if (isset($params['message_sent'])) {
        $data['message_sent'] = intval($params['message_sent']);
    }
    if (isset($params['yesterdays_status'])) {
        $data['yesterdays_status'] = sanitize_text_field($params['yesterdays_status']);
    }
    if (isset($params['todays_status'])) {
        $data['todays_status'] = sanitize_text_field($params['todays_status']);
    }
    // ---> NEW: Saves the actual message text
    if (isset($params['message'])) {
        $data['message'] = sanitize_textarea_field($params['message']);
    }

    $wpdb->update($table, $data, array('id' => $id));
    return rest_ensure_response(array('success' => true));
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

    $wpdb->insert(
        $table,
        array(
            'first_name'   => sanitize_text_field($params['first_name']),
            'last_name'    => sanitize_text_field($params['last_name']),
            'phone_number' => sanitize_text_field($params['phone_number']),
            'store'        => sanitize_text_field($params['store']),
            'role'         => sanitize_text_field($params['role'] ?? ''),
            'message_sent' => 0,
            'unsubscribed' => 0
        )
    );
    return rest_ensure_response(array('success' => true, 'id' => $wpdb->insert_id));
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

    // Strip the leading +1 country code to match stored phone numbers
    $phone = preg_replace('/^\+1/', '', $from);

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
        $from = preg_replace('/^\+1/', '', $msg['from'] ?? '');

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