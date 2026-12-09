# Franchise PDF intake (staging only)

The intake feature defaults to OFF. Do not enable on production until the tests
and a consenting test submission pass. Never commit credential or folder IDs.

Configuration: FRANCHISE_PDF_INTAKE_ENABLED=true, FRANCHISE_INCOMING_FOLDER_ID.
Reuse the existing WhatsApp token and verified webhook signature. For Drive
use an explicitly authorized Shared Drive with GOOGLE_SERVICE_ACCOUNT or use
FRANCHISE_DRIVE_OAUTH_JSON (client_id, client_secret, refresh_token) from a
secure user OAuth setup. Do not publicly share applicant documents.

The webhook captures only clearly identified FF/CBC application PDF filenames
or the explicit caption FCS-FF or FCS-CBC. Other documents follow the old
routing. A renamed PDF without a matching caption will not enter this intake.
Original bytes and checksum are verified before acknowledging. Failed storage
returns 503, permitting Meta retry; the retry window is finite, not a backup.
Event hashes in Drive metadata prevent normal retry duplication across
restarts, and in-process locks coalesce concurrent events. Use a single
instance and do not run parallel intake workers; Drive search/create is not
an atomic distributed lock. Test retry, restart and archive visibility.

The independent Diary Register processor must review content, reject blanks,
deduplicate logical applications, allocate permanent numbers in one writer,
retain originals, and prepare a pending acknowledgement. This branch includes an optional acknowledgement outbox, disabled by default.
It matches the sheet mobile to a keyed proof of the verified sender, checks
that the original PDF is archived and verified, and sends only within 23h50m
of the incoming Meta timestamp. It does not process historic app-only chats,
create diary numbers, or send outside the service window. Configure
FRANCHISE_ARCHIVE_FOLDER_ID and FRANCHISE_DIARY_SEND_ENABLED=true only after
end-to-end testing. Run exactly one sender worker, with no overlapping
instances during deployment and no sheet sorting during processing. Drive
markers persist before sends; ambiguous outcomes remain for manual review,
not automatic resend. Accepted by Meta is not delivered. Approved templates
for older submissions and delivery-status reconciliation are separate work.

Acceptance: npm test; verify authorized private folder permissions, matching
phone number and app webhook, real media URL, file checksum, Drive visibility
after archive, duplicate delivery, failure/retry, coexistence with calls and
ordinary bot messages, and end-to-end diary + acknowledgement. No production
enablement before successful checks.
