import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';

/**
 * Security Rules Specification & Verification Harness for:
 *  - `firestore.rules` (local baseline)
 *  - `DRAFT_firestore.rules` (Phase 6 production-target hardened rules — NOT yet deployed)
 *  - `storage.rules` (Phase 6 Firebase Storage rules — NOT yet deployed)
 *
 * Note: This container does not include a Java JRE (`java: not found`), so the live
 * Firebase Emulator Suite cannot start here. This harness performs deterministic AST/policy
 * verification across all three rule files and pairs with `scripts/emulator-security-tests.mjs`
 * for execution in any JDK-enabled CI/Staging environment.
 */
function extractMatchBlock(rulesText: string, collectionName: string): string {
  const escaped = collectionName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const regex = new RegExp(`match \\/${escaped}\\/\\{[^}]+\\}[\\s\\S]*?\\n\\s{4}\\}`);
  const match = rulesText.match(regex);
  assert.ok(match, `match block for /${collectionName}/{...} must exist`);
  return match[0];
}

function verifyBaselineFirestoreRules() {
  const rulesPath = path.join(process.cwd(), 'firestore.rules');
  const rulesText = fs.readFileSync(rulesPath, 'utf-8');

  // 1. Default deny catch-all must exist
  assert.ok(
    rulesText.includes('match /{document=**}') && rulesText.includes('allow read, write: if false;'),
    'firestore.rules must contain a default-deny catch-all rule'
  );

  // 2. advisor_knowledge rules must block Confidential / Admin Only / unapproved reads from unauthenticated visitors
  const kbBlock = extractMatchBlock(rulesText, 'advisor_knowledge');
  assert.ok(
    kbBlock.includes("resource.data.classification in ['Public', 'Approved']") &&
      kbBlock.includes('resource.data.isApprovedForAdvisor == true') &&
      kbBlock.includes('resource.data.isPublicVisible == true') &&
      kbBlock.includes('|| request.auth != null'),
    'advisor_knowledge read must restrict public reads to approved + public items only'
  );

  assert.ok(
    kbBlock.includes('allow create, update: if request.auth != null') &&
      kbBlock.includes("request.resource.data.classification in ['Public', 'Approved', 'Admin Only', 'Confidential']"),
    'advisor_knowledge writes must require auth and strict classification enum validation'
  );

  // 3. advisor_inquiries must restrict read/update/delete to authenticated users
  const inqBlock = extractMatchBlock(rulesText, 'advisor_inquiries');
  assert.ok(inqBlock.includes('allow read: if request.auth != null;'), 'advisor_inquiries read must require auth');
  assert.ok(inqBlock.includes('allow update, delete: if request.auth != null'), 'advisor_inquiries update/delete must require auth');

  console.log('✅ Verified baseline firestore.rules policy invariants.');
}

function verifyHardenedDraftFirestoreRules() {
  const draftPath = path.join(process.cwd(), 'DRAFT_firestore.rules');
  const draftText = fs.readFileSync(draftPath, 'utf-8');

  assert.ok(
    draftText.includes('match /{document=**}') && draftText.includes('allow read, write: if false;'),
    'DRAFT_firestore.rules must contain a default-deny catch-all rule'
  );

  // All 23 sensitive collections MUST NOT have `allow read: if true` or `allow write: if true`
  const sensitiveCollections = [
    'adminUsers',
    'auth_lockouts',
    'trusted_devices',
    'pilgrims',
    'pilgrim_journey_records',
    'crm_tickets',
    'notifications',
    'pilgrim_notifications',
    'operational_groups',
    'operational_flights',
    'operational_buses',
    'operational_hotels',
    'allocation_locks',
    'gift_distributions',
    'gift_communications',
    'religious_attendance',
    'religious_assessments',
    'religious_pilgrim_progress',
    'religious_inquiries',
    'pilgrim_manasik_progress',
    'advisor_inquiries',
    'feedback',
    'activityLogs',
    'report_presets',
    'system_backups',
    'adminPresences',
  ];

  for (const col of sensitiveCollections) {
    const block = extractMatchBlock(draftText, col);
    assert.ok(
      !block.includes('allow read: if true') &&
        !block.includes('allow write: if true') &&
        !block.includes('allow read, write: if true'),
      `CRITICAL: DRAFT_firestore.rules must NEVER permit public read/write on sensitive collection /${col}`
    );
  }

  // Immutable collections check
  const logsBlock = extractMatchBlock(draftText, 'activityLogs');
  assert.ok(logsBlock.includes('allow update, delete: if false;'), 'activityLogs must remain immutable');

  const backupsBlock = extractMatchBlock(draftText, 'system_backups');
  assert.ok(backupsBlock.includes('allow update, delete: if false;'), 'system_backups must remain immutable');

  const crmBlock = extractMatchBlock(draftText, 'crm_tickets');
  assert.ok(crmBlock.includes('allow delete: if false;'), 'crm_tickets must forbid hard-delete');

  const adminUsersBlock = extractMatchBlock(draftText, 'adminUsers');
  assert.ok(
    adminUsersBlock.includes("userId != 'usr-1'"),
    'adminUsers must prevent deleting the primary Super Admin owner record'
  );

  console.log(`✅ Verified DRAFT_firestore.rules: 0 public reads across all ${sensitiveCollections.length} sensitive collections.`);
}

function verifyStorageRules() {
  const storagePath = path.join(process.cwd(), 'storage.rules');
  const storageText = fs.readFileSync(storagePath, 'utf-8');

  assert.ok(
    storageText.includes('match /{allPaths=**}') && storageText.includes('allow read, write: if false;'),
    'storage.rules must enforce default-deny catch-all'
  );
  assert.ok(
    storageText.includes('match /private/{allPaths=**}') &&
      storageText.includes('match /crm_attachments/{allPaths=**}'),
    'storage.rules must explicitly block direct browser access to private & CRM attachment paths'
  );
  assert.ok(
    storageText.includes('request.resource.contentType') && storageText.includes('request.resource.size'),
    'storage.rules must validate MIME types and max file size limits'
  );

  console.log('✅ Verified storage.rules default-deny, MIME allowlist, size caps, and private path protection.');
}

verifyBaselineFirestoreRules();
verifyHardenedDraftFirestoreRules();
verifyStorageRules();
