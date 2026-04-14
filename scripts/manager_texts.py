import os
import json
import ftplib
import io
import time
import re
import imaplib
import email
import pdfplumber
import requests
import logging
from datetime import datetime
from zoneinfo import ZoneInfo
from twilio.rest import Client

# --- Suppress harmless pdfplumber font warnings ---
logging.getLogger("pdfminer").setLevel(logging.ERROR)

# --- CONFIGURATION ---
EMAIL_USER = os.environ.get('EMAIL_USER')
EMAIL_PASS = os.environ.get('EMAIL_PASS')
FTP_HOST = os.environ.get("FTP_HOST")
FTP_USER = os.environ.get("FTP_USER")
FTP_PASS = os.environ.get("FTP_PASS")

TARGET_DIR = "/public_html/pacesetterNotifications"
TARGET_FILENAME = "financeManagerNotifications.json"
LOOKER_SENDER = "looker-studio-noreply@google.com"

TWILIO_SID = os.environ.get("TWILIO_ACCOUNT_SID")
TWILIO_TOKEN = os.environ.get("TWILIO_AUTH_TOKEN")
TWILIO_FROM = os.environ.get("TWILIO_FROM_NUMBER")
API_BASE = "https://rohrmanacademy.com/wp-json/finance/v1"

def fetch_latest_looker_pdf():
    for attempt in range(1, 4):
        try:
            mail = imaplib.IMAP4_SSL("imap.gmail.com")
            mail.login(EMAIL_USER, EMAIL_PASS)
            mail.select("inbox")
            status, messages = mail.search(None, f'(FROM "{LOOKER_SENDER}")')

            if status == 'OK' and messages[0].split():
                latest_id = messages[0].split()[-1]
                status, data = mail.fetch(latest_id, "(RFC822)")
                msg = email.message_from_bytes(data[0][1])

                for part in msg.walk():
                    if part.get_content_type() == 'application/pdf':
                        pdf_data = part.get_payload(decode=True)
                        mail.logout()
                        return io.BytesIO(pdf_data)
            mail.logout()
        except Exception:
            time.sleep(10)
    return None

def clean_val(val):
    if not val or val == "0%": return "0"
    return str(val).replace(',', '').replace('$', '').replace('%', '').strip()

def parse_manager_pdf(pdf_stream, today_str):
    new_data = []
    seen_managers = set()

    with pdfplumber.open(pdf_stream) as pdf:
        if len(pdf.pages) <= 4: return []
        text = pdf.pages[4].extract_text()
        if not text: return []

        for line in text.split('\n'):
            match = re.match(r'^(\d+)\.?\s+(.*)', line)
            if not match: continue

            parts = match.group(2).replace("No data", "0%").split()
            if len(parts) >= 7:
                try:
                    smart_driver, vsc, points_val, units_val, status_val, id_val = parts[-1], parts[-2], parts[-3], parts[-4], parts[-5], parts[-6]
                    name_store_parts = parts[:-6]

                    if len(name_store_parts) >= 3 and name_store_parts[-3] == "Fort" and name_store_parts[-2] == "Wayne":
                        store_name, manager_name = " ".join(name_store_parts[-3:]), " ".join(name_store_parts[:-3])
                    elif len(name_store_parts) > 2:
                        store_name, manager_name = " ".join(name_store_parts[-2:]), " ".join(name_store_parts[:-2])
                    else:
                        store_name, manager_name = name_store_parts[-1], name_store_parts[0]

                    unique_key = (manager_name.strip(), store_name.strip())
                    if unique_key in seen_managers: continue
                    seen_managers.add(unique_key)

                    new_data.append({
                        "Date": today_str,
                        "Finance Manager": manager_name.strip(),
                        "Store": store_name.strip(),
                        "ID": id_val,
                        "Status": status_val,
                        "Units": float(clean_val(units_val)),
                        "Points": int(float(clean_val(points_val))),
                        "VSC %": float(clean_val(vsc)) / 100.0 if '%' in vsc else float(clean_val(vsc)),
                        "Smart Driver": float(clean_val(smart_driver)) / 100.0 if '%' in smart_driver else float(clean_val(smart_driver))
                    })
                except Exception:
                    continue
    return new_data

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

def find_db_manager(name, manager_db_map):
    """Find a database manager entry, handling multi-word names."""
    lookup = name.lower().replace("  ", " ").strip()

    # Exact match
    if lookup in manager_db_map:
        return manager_db_map[lookup]

    # Substring match: DB name in PDF name or vice versa
    for db_name, m in manager_db_map.items():
        if db_name in lookup or lookup in db_name:
            return m

    # First name matches + any last name word overlaps
    parts = lookup.split()
    if len(parts) >= 2:
        for db_name, m in manager_db_map.items():
            db_parts = db_name.split()
            if len(db_parts) >= 2 and parts[0] == db_parts[0]:
                if any(p in parts[1:] for p in db_parts[1:]):
                    return m

    return {}

def main():
    # ---> FORCE TIMEZONE TO INDIANA <---
    tz = ZoneInfo("America/Indiana/Indianapolis")
    today = datetime.now(tz)

    if today.day <= 9: return

    # 1. Reset all 'Sent' checkboxes to unchecked for the new day
    try:
        requests.post(f"{API_BASE}/reset-sent")
        print("✅ Successfully reset all 'Sent' checkboxes for the new day.")
    except Exception as e:
        print(f"Failed to reset checkboxes: {e}")

    pdf_stream = fetch_latest_looker_pdf()
    if not pdf_stream:
        print("❌ No PDF found or failed to fetch.")
        return

    today_str = today.strftime("%b %d, %Y")
    today_data = parse_manager_pdf(pdf_stream, today_str)

    if not today_data:
        print("❌ No data parsed from PDF.")
        return

    manager_db_map = fetch_managers_from_site()

    try:
        ftp = connect_ftp_robustly()
        ftp.cwd(TARGET_DIR)

        existing_data = []
        try:
            r = io.BytesIO()
            ftp.retrbinary(f"RETR {TARGET_FILENAME}", r.write)
            existing_data = json.loads(r.getvalue().decode('utf-8'))
        except Exception:
            pass

        existing_dates = list(set([d.get("Date") for d in existing_data if d.get("Date") and d.get("Date") != today_str]))

        filtered_data = []
        if existing_dates:
            existing_dates.sort(key=lambda x: get_date_object(x) or datetime.min)
            previous_day_str = existing_dates[-1]
            filtered_data = [d for d in existing_data if d.get("Date") == previous_day_str]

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

            if db_id:
                try:
                    requests.post(f"{API_BASE}/update", json={
                        "id": db_id,
                        "yesterdays_status": prev_status,
                        "todays_status": curr_status
                    })
                except Exception:
                    pass

            if len(history) > 1 and curr_status != prev_status and phone and twilio_client:
                first_name = name.split()[0].title()
                p_stat = prev_status.upper()
                c_stat = curr_status.upper()

                if p_stat == 'MENTOR' and c_stat == 'HITTER':
                    msg_body = f"Good morning {first_name},\n\nWe wanted to let you know that your status has moved from MENTOR to HITTER.\n\nNesta"
                elif p_stat == 'HITTER' and c_stat == 'BUILDER':
                    msg_body = f"Good morning {first_name},\n\nWe wanted to notify you that you have moved from HITTER to BUILDER. There is still time to improve this month. Please reach out to JT, Chance or myself. We would love to help you get back to HITTER.\n\nNesta"
                elif p_stat == 'BUILDER' and c_stat == 'UNDERPERFORMER':
                    msg_body = f"Good morning {first_name},\n\nWe wanted to notify you that your status has moved from BUILDER to UNDERPERFORMER. There is still time to improve your numbers this month. Please reach out to JT, Chance, or myself for any support you need. We are here to help.\n\nNesta"
                elif p_stat == 'MENTOR' and c_stat == 'BUILDER':
                    msg_body = f"Good morning {first_name},\n\nWe wanted to notify you that your status has moved from MENTOR to BUILDER. There is still time to recover this month. Please reach out to JT, Chance, or myself so we can help you get back on track.\n\nNesta"
                elif p_stat == 'MENTOR' and c_stat == 'UNDERPERFORMER':
                    msg_body = f"Good morning {first_name},\n\nWe wanted to notify you that your status has moved from MENTOR to UNDERPERFORMER. Please reach out to JT, Chance, or myself so we can discuss how to support you in improving these numbers.\n\nNesta"
                elif p_stat == 'HITTER' and c_stat == 'UNDERPERFORMER':
                    msg_body = f"Good morning {first_name},\n\nWe wanted to notify you that your status has moved from HITTER to UNDERPERFORMER. There is still time to improve this month. Please reach out to JT, Chance, or myself for any support you need.\n\nNesta"
                elif p_stat == 'BUILDER' and c_stat == 'HITTER':
                    msg_body = f"Good morning {first_name},\n\nCongratulations on the improvement. You have moved from BUILDER to HITTER. Keep up the good work and let's finish the month strong.\n\nNesta"
                elif p_stat == 'HITTER' and c_stat == 'MENTOR':
                    msg_body = f"Good morning {first_name},\n\nCongratulations on reaching MENTOR status. Thank you for setting a high standard. Keep up the excellent performance.\n\nNesta"
                elif p_stat == 'UNDERPERFORMER' and c_stat == 'BUILDER':
                    msg_body = f"Good morning {first_name},\n\nWe wanted to share that you have moved from UNDERPERFORMER to BUILDER. This is a solid improvement. Please let us know if you need any support from JT, Chance, or myself to reach the next tier.\n\nNesta"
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

        for item in final_data:
            item.pop('_date_obj', None)

        ftp.storbinary(f"STOR {TARGET_FILENAME}", io.BytesIO(json.dumps(final_data, indent=4).encode('utf-8')))
        ftp.quit()
        print("✅ JSON file successfully updated and uploaded to FTP.")

    except Exception as e:
        print(f"❌ An error occurred during FTP process or logic: {e}")

if __name__ == "__main__":
    main()
