/**
 * Live Firebase Emulator Suite Security Rules Test Suite
 * Tests `DRAFT_firestore.rules` AND `storage.rules` live against local Firestore + Storage Emulators.
 *
 * Execution command:
 *   firebase emulators:exec --config firebase.emulator.json --project qaem-staging-emulator --only firestore,storage "node scripts/emulator-security-tests.mjs"
 */
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { initializeTestEnvironment, assertFails, assertSucceeds } from '@firebase/rules-unit-testing';
import { doc, getDoc, setDoc, updateDoc, deleteDoc, onSnapshot, setLogLevel } from 'firebase/firestore';
import { ref, uploadBytes, getDownloadURL, deleteObject } from 'firebase/storage';

setLogLevel('silent');

const results = [];

async function runScenario(id, title, fn) {
  const start = Date.now();
  try {
    await fn();
    const ms = Date.now() - start;
    results.push({ id, title, status: 'PASS', ms });
    console.log(`  ✅ [${id}] ${title} (${ms}ms)`);
  } catch (err) {
    const ms = Date.now() - start;
    results.push({ id, title, status: 'FAIL', ms, error: err?.message || String(err) });
    console.error(`  ❌ [${id}] ${title} (${ms}ms):`, err?.message || err);
    throw err;
  }
}

async function main() {
  const firestoreRules = fs.readFileSync(path.join(process.cwd(), 'DRAFT_firestore.rules'), 'utf-8');
  const storageRules = fs.readFileSync(path.join(process.cwd(), 'storage.rules'), 'utf-8');

  const testEnv = await initializeTestEnvironment({
    projectId: 'qaem-staging-emulator',
    firestore: {
      host: '127.0.0.1',
      port: 8080,
      rules: firestoreRules,
    },
    storage: {
      host: '127.0.0.1',
      port: 9199,
      rules: storageRules,
    },
  });

  try {
    await testEnv.clearFirestore();

    // Seed baseline test fixtures with security rules bypassed (emulator admin seed only)
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();

      // Public catalog & settings
      await setDoc(doc(db, 'packages/pkg1'), { title: 'باقة القائم الذهبية 1448' });
      await setDoc(doc(db, 'announcements/ann1'), { title: 'موعد انطلاق القافلة' });
      await setDoc(doc(db, 'settings/campaign'), { campaignName: 'قافلة القائم' });
      await setDoc(doc(db, 'settings/crm_config'), { slaEnabled: true });
      await setDoc(doc(db, 'seasons/1448'), { name: 'موسم 1448هـ', hijriYear: '1448', status: 'active' });
      await setDoc(doc(db, 'manasik_stages/stage1'), { title: 'الإحرام', order: 1, isEnabled: true, rituals: [] });
      await setDoc(doc(db, 'journey_schedule_events/ev1'), {
        stageType: 'assembly',
        title: 'نقطة التجمع',
        description: 'التجمع في المقر',
        date: '2026-05-20',
        targetAudienceType: 'all',
        seasonYear: '1448',
      });
      await setDoc(doc(db, 'pilgrim_guide_items/g1'), {
        category: 'instructions',
        title: 'تعليمات السفر',
        content: 'إحضار الهوية والتصريح',
        targetAudienceType: 'all',
        seasonYear: '1448',
      });
      await setDoc(doc(db, 'advisor_knowledge/kb_pub'), {
        title: 'سؤال عام',
        content: 'محتوى معتمد للعموم',
        classification: 'Approved',
        isApprovedForAdvisor: true,
        isPublicVisible: true,
      });
      await setDoc(doc(db, 'advisor_knowledge/kb_admin'), {
        title: 'مذكرة داخلية',
        content: 'للمشرفين فقط',
        classification: 'Admin Only',
        isApprovedForAdvisor: false,
        isPublicVisible: false,
      });
      await setDoc(doc(db, 'advisor_knowledge/kb_sec'), {
        title: 'بيان سري',
        content: 'معلومات مالية سرية',
        classification: 'Confidential',
        isApprovedForAdvisor: false,
        isPublicVisible: false,
      });

      // 5 Official RBAC Staff Roles + Primary Owner + Suspended Staff
      await setDoc(doc(db, 'adminUsers/usr-1'), { username: 'alqaemhajj313@gmail.com', role: 'الإدارة العامة', status: 'active' });
      await setDoc(doc(db, 'adminUsers/staff-general'), { username: 'general@qaem.sa', role: 'الإدارة العامة', status: 'active' });
      await setDoc(doc(db, 'adminUsers/staff-office'), { username: 'office@qaem.sa', role: 'الإشراف المكتبي', status: 'active' });
      await setDoc(doc(db, 'adminUsers/staff-finance'), { username: 'finance@qaem.sa', role: 'الإشراف المالي', status: 'active' });
      await setDoc(doc(db, 'adminUsers/staff-religious'), { username: 'religious@qaem.sa', role: 'الإشراف الديني', status: 'active' });
      await setDoc(doc(db, 'adminUsers/staff-cultural'), { username: 'cultural@qaem.sa', role: 'الإشراف الثقافي', status: 'active' });
      await setDoc(doc(db, 'adminUsers/staff-suspended'), { username: 'suspended@qaem.sa', role: 'الإشراف المكتبي', status: 'suspended' });

      // Sensitive PII, Auth, CRM, Operations & Governance fixtures
      await setDoc(doc(db, 'pilgrims/p1'), { nationalId: '1011111111', firstName: 'أحمد', status: 'مؤكد' });
      await setDoc(doc(db, 'pilgrims/p2'), { nationalId: '1022222222', firstName: 'سارة', status: 'مؤكد' });
      await setDoc(doc(db, 'pilgrim_journey_records/p1'), {
        pilgrimId: 'p1',
        seasonYear: '1448',
        adminNotes: [{ id: 'n1', content: 'ملاحظة داخلية سرية جداً' }],
      });
      await setDoc(doc(db, 'pilgrim_notifications/inb1'), {
        pilgrimId: '1011111111',
        notificationId: 'not1',
        title: 'إشعار خاص',
        isRead: false,
      });
      await setDoc(doc(db, 'notifications/not1'), { title: 'تنبيه إداري', body: 'نص التنبيه' });
      await setDoc(doc(db, 'crm_tickets/t1'), {
        ticketNumber: 'CRM-1001',
        pilgrimName: 'أحمد العلي',
        pilgrimNationalId: '1011111111',
        categoryName: 'استفسار عن الحجز',
        subject: 'تعديل السكن',
        description: 'أرغب في التسكين بجوار العائلة',
        priority: 'متوسط',
        status: 'جديد',
        department: 'مركز خدمة الحجاج',
        messages: [{ id: 'm1', body: 'ملاحظة داخلية بين الموظفين', isInternalNote: true }],
      });
      await setDoc(doc(db, 'operational_groups/grp1'), { groupNumber: 'G1', name: 'المجموعة الأولى', seasonYear: '1448', capacity: 45 });
      await setDoc(doc(db, 'operational_flights/flt1'), { airline: 'الخطوط السعودية', flightNumber: 'SV101', seasonYear: '1448', capacity: 120 });
      await setDoc(doc(db, 'operational_buses/bus1'), { busNumber: 'B-01', seasonYear: '1448', capacity: 48 });
      await setDoc(doc(db, 'operational_hotels/htl1'), { hotelName: 'فندق مكة', location: 'مكة المكرمة', seasonYear: '1448', rooms: [] });
      await setDoc(doc(db, 'allocation_locks/lock1'), {
        resourceType: 'bus_seat',
        resourceKey: 'B-01:12',
        holderPilgrimIds: ['p1'],
        capacity: 1,
      });
      await setDoc(doc(db, 'activityLogs/log1'), { action: 'عملية مسجلة غير قابلة للتعديل' });
      await setDoc(doc(db, 'system_backups/bk1'), {
        versionLabel: 'v1.0-pre-release',
        sha256Checksum: 'a'.repeat(64),
        sizeBytes: 1024,
        totalDocuments: 50,
        status: 'verified',
      });
      await setDoc(doc(db, 'auth_lockouts/lock-user1'), { attempts: 5, lockedUntil: Date.now() + 900000 });
      await setDoc(doc(db, 'trusted_devices/dev-office'), {
        userId: 'staff-office',
        deviceTokenHash: 'b'.repeat(64),
        deviceFingerprint: 'c'.repeat(64),
        biometricEnabled: true,
      });
      await setDoc(doc(db, 'trusted_devices/dev-general'), {
        userId: 'staff-general',
        deviceTokenHash: 'd'.repeat(64),
        deviceFingerprint: 'e'.repeat(64),
        biometricEnabled: false,
      });
      await setDoc(doc(db, 'advisor_inquiries/inq1'), { question: 'سؤال', answer: 'إجابة' });
      await setDoc(doc(db, 'feedback/fb1'), { rating: 5, comment: 'ممتاز' });

      // Seed public & private storage objects
      const adminStorage = ctx.storage();
      await uploadBytes(
        ref(adminStorage, 'media/1448/banner.webp'),
        new Uint8Array([0x52, 0x49, 0x46, 0x46]),
        { contentType: 'image/webp' }
      );
      await uploadBytes(
        ref(adminStorage, 'private/pilgrim_id.jpg'),
        new Uint8Array([0xff, 0xd8, 0xff, 0xe0]),
        { contentType: 'image/jpeg' }
      );
      await uploadBytes(
        ref(adminStorage, 'crm_attachments/t1/doc.pdf'),
        new Uint8Array([0x25, 0x50, 0x44, 0x46]),
        { contentType: 'application/pdf' }
      );
    });

    // Contexts
    const unauthCtx = testEnv.unauthenticatedContext();
    const pilgrimACtx = testEnv.authenticatedContext('pilgrim-a', { email: 'pilgrimA@example.com', email_verified: true });
    const superAdminCtx = testEnv.authenticatedContext('owner-uid', { email: 'alqaemhajj313@gmail.com', email_verified: true });
    const generalCtx = testEnv.authenticatedContext('staff-general', { email: 'general@qaem.sa', email_verified: true });
    const officeCtx = testEnv.authenticatedContext('staff-office', { email: 'office@qaem.sa', email_verified: true });
    const financeCtx = testEnv.authenticatedContext('staff-finance', { email: 'finance@qaem.sa', email_verified: true });
    const religiousCtx = testEnv.authenticatedContext('staff-religious', { email: 'religious@qaem.sa', email_verified: true });
    const culturalCtx = testEnv.authenticatedContext('staff-cultural', { email: 'cultural@qaem.sa', email_verified: true });
    const suspendedCtx = testEnv.authenticatedContext('staff-suspended', { email: 'suspended@qaem.sa', email_verified: true });

    const unauthDb = unauthCtx.firestore();
    const pilgrimADb = pilgrimACtx.firestore();
    const superAdminDb = superAdminCtx.firestore();
    const generalDb = generalCtx.firestore();
    const officeDb = officeCtx.firestore();
    const financeDb = financeCtx.firestore();
    const religiousDb = religiousCtx.firestore();
    const culturalDb = culturalCtx.firestore();
    const suspendedDb = suspendedCtx.firestore();

    console.log('\n🧪 Running 12 Live Firebase Emulator Security Rule Scenarios (Firestore + Storage)...\n');

    // Scenario 1: Public allowed reads
    await runScenario('S01', 'القراءات العامة المسموحة فقط (packages, announcements, settings/campaign, approved KB, manasik, seasons)', async () => {
      await assertSucceeds(getDoc(doc(unauthDb, 'packages/pkg1')));
      await assertSucceeds(getDoc(doc(unauthDb, 'announcements/ann1')));
      await assertSucceeds(getDoc(doc(unauthDb, 'settings/campaign')));
      await assertSucceeds(getDoc(doc(unauthDb, 'seasons/1448')));
      await assertSucceeds(getDoc(doc(unauthDb, 'manasik_stages/stage1')));
      await assertSucceeds(getDoc(doc(unauthDb, 'journey_schedule_events/ev1')));
      await assertSucceeds(getDoc(doc(unauthDb, 'pilgrim_guide_items/g1')));
      await assertSucceeds(getDoc(doc(unauthDb, 'advisor_knowledge/kb_pub')));
    });

    // Scenario 2: Unauthorized reads blocked across all sensitive collections
    await runScenario('S02', 'رفض جميع القراءات غير المصرح بها للمجموعات الحساسة (19 مساراً حساساً)', async () => {
      const sensitivePaths = [
        'pilgrims/p1',
        'adminUsers/usr-1',
        'adminUsers/staff-office',
        'crm_tickets/t1',
        'pilgrim_journey_records/p1',
        'pilgrim_notifications/inb1',
        'notifications/not1',
        'operational_groups/grp1',
        'operational_flights/flt1',
        'operational_buses/bus1',
        'operational_hotels/htl1',
        'allocation_locks/lock1',
        'activityLogs/log1',
        'system_backups/bk1',
        'auth_lockouts/lock-user1',
        'trusted_devices/dev-office',
        'settings/crm_config',
        'advisor_inquiries/inq1',
        'feedback/fb1',
      ];
      for (const p of sensitivePaths) {
        await assertFails(getDoc(doc(unauthDb, p)));
      }
    });

    // Scenario 3: Unauthorized writes blocked (including default-deny catch-all)
    await runScenario('S03', 'رفض جميع الكتابات غير المصرح بها وإغلاق المسارات المجهولة (Default-Deny)', async () => {
      await assertFails(setDoc(doc(unauthDb, 'pilgrims/p_evil'), { nationalId: '1099999999', firstName: 'مخترق' }));
      await assertFails(setDoc(doc(unauthDb, 'adminUsers/evil'), { username: 'x@x.com', role: 'الإدارة العامة' }));
      await assertFails(setDoc(doc(unauthDb, 'packages/pkg_evil'), { title: 'باقة مزيفة' }));
      await assertFails(setDoc(doc(unauthDb, 'announcements/ann_evil'), { title: 'إعلان مزيف' }));
      await assertFails(setDoc(doc(unauthDb, 'settings/campaign'), { campaignName: 'اختراق' }));
      await assertFails(setDoc(doc(unauthDb, 'crm_tickets/t_evil'), { subject: 'اختراق' }));
      await assertFails(setDoc(doc(unauthDb, 'operational_buses/bus_evil'), { busNumber: 'X', seasonYear: '1448', capacity: 40 }));
      await assertFails(setDoc(doc(unauthDb, 'activityLogs/log_evil'), { action: 'تزوير' }));
      await assertFails(setDoc(doc(unauthDb, 'unknown_collection/x'), { foo: 'bar' }));
    });

    // Scenario 4: Cross-pilgrim & non-staff authenticated user isolation
    await runScenario('S04', 'منع وصول أي مستخدم مصادق غير موظف لبيانات حاج آخر أو سجلات النظام (IDOR)', async () => {
      await assertFails(getDoc(doc(pilgrimADb, 'pilgrims/p2')));
      await assertFails(updateDoc(doc(pilgrimADb, 'pilgrims/p2'), { status: 'مؤكد' }));
      await assertFails(getDoc(doc(pilgrimADb, 'pilgrim_notifications/inb1')));
      await assertFails(getDoc(doc(pilgrimADb, 'crm_tickets/t1')));
      await assertFails(getDoc(doc(pilgrimADb, 'pilgrim_journey_records/p1')));
      await assertFails(getDoc(doc(pilgrimADb, 'adminUsers/staff-office')));
      await assertFails(getDoc(doc(pilgrimADb, 'trusted_devices/dev-office')));
    });

    // Scenario 5: Internal notes & confidential/admin-only knowledge blocked for non-staff
    await runScenario('S05', 'حجب الملاحظات الداخلية والمعرفة السرية (Confidential / Admin Only) عن غير الموظفين', async () => {
      await assertFails(getDoc(doc(unauthDb, 'advisor_knowledge/kb_admin')));
      await assertFails(getDoc(doc(unauthDb, 'advisor_knowledge/kb_sec')));
      await assertFails(getDoc(doc(pilgrimADb, 'advisor_knowledge/kb_admin')));
      await assertFails(getDoc(doc(pilgrimADb, 'advisor_knowledge/kb_sec')));
      await assertFails(getDoc(doc(pilgrimADb, 'pilgrim_journey_records/p1')));
      await assertFails(getDoc(doc(pilgrimADb, 'crm_tickets/t1')));
      // Verified staff can read internal knowledge
      await assertSucceeds(getDoc(doc(officeDb, 'advisor_knowledge/kb_admin')));
      await assertSucceeds(getDoc(doc(officeDb, 'crm_tickets/t1')));
    });

    // Scenario 6: Staff privilege escalation & 5-role RBAC + suspended staff block
    await runScenario('S06', 'التحقق من مصفوفة الصلاحيات للأدوار الخمسة ومنع تصعيد الصلاحيات وإيقاف الحساب المعلّق', async () => {
      // Finance cannot escalate to adminUsers or touch operations/packages/announcements/activityLogs
      await assertSucceeds(getDoc(doc(financeDb, 'pilgrims/p1')));
      await assertSucceeds(updateDoc(doc(financeDb, 'pilgrims/p1'), { nationalId: '1011111111', firstName: 'أحمد', paymentReceived: true }));
      await assertFails(setDoc(doc(financeDb, 'adminUsers/staff-finance'), { username: 'finance@qaem.sa', role: 'الإدارة العامة' }));
      await assertFails(setDoc(doc(financeDb, 'operational_buses/bus2'), { busNumber: 'B-02', seasonYear: '1448', capacity: 45 }));
      await assertFails(getDoc(doc(financeDb, 'activityLogs/log1')));

      // Religious cannot modify pilgrims or adminUsers, CAN write manasik_stages
      await assertFails(updateDoc(doc(religiousDb, 'pilgrims/p1'), { nationalId: '1011111111', firstName: 'أحمد', status: 'مؤكد' }));
      await assertFails(setDoc(doc(religiousDb, 'adminUsers/new'), { username: 'x', role: 'الإدارة العامة' }));
      await assertSucceeds(setDoc(doc(religiousDb, 'manasik_stages/stage2'), { title: 'الطواف', order: 2, isEnabled: true, rituals: [] }));

      // Cultural cannot modify pilgrims or hotels, CAN write announcements
      await assertFails(updateDoc(doc(culturalDb, 'pilgrims/p1'), { nationalId: '1011111111', firstName: 'أحمد', status: 'مؤكد' }));
      await assertFails(setDoc(doc(culturalDb, 'operational_hotels/htl2'), { hotelName: 'فندق', location: 'منى', seasonYear: '1448', rooms: [] }));
      await assertSucceeds(setDoc(doc(culturalDb, 'announcements/ann2'), { title: 'ندوة ثقافية جديدة' }));

      // Office cannot manage adminUsers, cannot delete pilgrims, cannot read activityLogs
      await assertFails(setDoc(doc(officeDb, 'adminUsers/new2'), { username: 'y', role: 'الإشراف المكتبي' }));
      await assertFails(deleteDoc(doc(officeDb, 'pilgrims/p1')));
      await assertFails(getDoc(doc(officeDb, 'activityLogs/log1')));

      // Suspended staff blocked from ALL sensitive collections
      await assertFails(getDoc(doc(suspendedDb, 'pilgrims/p1')));
      await assertFails(getDoc(doc(suspendedDb, 'crm_tickets/t1')));
      await assertFails(setDoc(doc(suspendedDb, 'operational_buses/bus_susp'), { busNumber: 'B-99', seasonYear: '1448', capacity: 45 }));

      // General Admin permitted within RBAC scope
      await assertSucceeds(getDoc(doc(generalDb, 'adminUsers/staff-office')));
      await assertSucceeds(getDoc(doc(generalDb, 'activityLogs/log1')));
      await assertSucceeds(getDoc(doc(generalDb, 'system_backups/bk1')));
    });

    // Scenario 7: Schema & payload tampering blocked even for Super Admin
    await runScenario('S07', 'منع التلاعب بالمعرفات والبيانات والروابط الخبيثة (data: / javascript: / invalid enums)', async () => {
      await assertFails(setDoc(doc(superAdminDb, 'mediaAssets/m_evil'), {
        fileHash: 'abc',
        url: 'data:image/png;base64,AAAA',
        mimeType: 'image/png',
      }));
      await assertFails(setDoc(doc(superAdminDb, 'pilgrim_guide_items/g_xss'), {
        category: 'instructions',
        title: 'XSS',
        content: 'test',
        targetAudienceType: 'all',
        seasonYear: '1448',
        resourceUrl: 'javascript:alert(1)',
      }));
      await assertFails(setDoc(doc(superAdminDb, 'crm_tickets/t_bad_enum'), {
        ticketNumber: 'CRM-9',
        pilgrimName: 'أحمد',
        pilgrimNationalId: '1011111111',
        categoryName: 'عام',
        subject: 'عنوان',
        description: 'تفاصيل',
        priority: 'INVALID_PRIORITY',
        status: 'جديد',
        department: 'مركز خدمة الحجاج',
      }));
      await assertFails(setDoc(doc(officeDb, 'operational_hotels/htl_bad'), {
        hotelName: 'فندق',
        location: 'الرياض',
        seasonYear: '1448',
        rooms: [],
      }));
      await assertFails(setDoc(doc(officeDb, 'allocation_locks/lock_bad'), {
        resourceType: 'evil_type',
        resourceKey: 'k',
        holderPilgrimIds: [],
        capacity: 1,
      }));
      await assertFails(setDoc(doc(superAdminDb, 'system_backups/bk_bad'), {
        versionLabel: 'v2',
        sha256Checksum: 'short_invalid_hash',
        sizeBytes: 100,
        totalDocuments: 1,
        status: 'verified',
      }));
    });

    // Scenario 8: Sensitive deletions & append-only immutability enforced even against Super Admin
    await runScenario('S08', 'منع الحذف أو التعديل في السجلات المحمية (activityLogs, system_backups, crm_tickets, usr-1, settings/campaign)', async () => {
      await assertFails(updateDoc(doc(superAdminDb, 'activityLogs/log1'), { action: 'طمس السجل' }));
      await assertFails(deleteDoc(doc(superAdminDb, 'activityLogs/log1')));
      await assertFails(updateDoc(doc(superAdminDb, 'system_backups/bk1'), { status: 'failed' }));
      await assertFails(deleteDoc(doc(superAdminDb, 'system_backups/bk1')));
      await assertFails(deleteDoc(doc(superAdminDb, 'crm_tickets/t1')));
      await assertFails(deleteDoc(doc(superAdminDb, 'adminUsers/usr-1')));
      await assertFails(deleteDoc(doc(superAdminDb, 'settings/campaign')));
    });

    // Scenario 9: Live Firebase Storage Rules verification
    await runScenario('S09', 'التحقق الحي من قواعد Storage (حظر /private و /crm_attachments، فحص MIME والحجم وصلاحيات الحذف)', async () => {
      const unauthStorage = unauthCtx.storage();
      const staffStorage = officeCtx.storage();
      const superStorage = superAdminCtx.storage();

      // Public media read allowed
      await assertSucceeds(getDownloadURL(ref(unauthStorage, 'media/1448/banner.webp')));

      // Unauthenticated upload blocked
      await assertFails(
        uploadBytes(ref(unauthStorage, 'media/1448/unauth.jpg'), new Uint8Array([1, 2, 3]), { contentType: 'image/jpeg' })
      );

      // Forbidden MIME types blocked even for authenticated staff
      await assertFails(
        uploadBytes(ref(staffStorage, 'media/1448/xss.html'), new Uint8Array([60, 115, 99, 114, 105, 112, 116, 62]), {
          contentType: 'text/html',
        })
      );
      await assertFails(
        uploadBytes(ref(staffStorage, 'media/1448/malware.exe'), new Uint8Array([0x4d, 0x5a]), {
          contentType: 'application/x-msdownload',
        })
      );

      // Oversized PDF (> 2MB) blocked
      const oversizedPdf = new Uint8Array(2 * 1024 * 1024 + 512);
      await assertFails(
        uploadBytes(ref(staffStorage, 'media/1448/too_big.pdf'), oversizedPdf, { contentType: 'application/pdf' })
      );

      // Valid authenticated image upload succeeds
      await assertSucceeds(
        uploadBytes(ref(staffStorage, 'media/1448/valid_banner.jpg'), new Uint8Array([0xff, 0xd8, 0xff, 0xe0]), {
          contentType: 'image/jpeg',
        })
      );

      // Non-SuperAdmin delete blocked; SuperAdmin delete succeeds
      await assertFails(deleteObject(ref(staffStorage, 'media/1448/valid_banner.jpg')));
      await assertSucceeds(deleteObject(ref(superStorage, 'media/1448/valid_banner.jpg')));

      // Private & CRM attachment paths blocked for EVERYONE (unauth, staff, AND even SuperAdmin via browser SDK)
      await assertFails(getDownloadURL(ref(unauthStorage, 'private/pilgrim_id.jpg')));
      await assertFails(getDownloadURL(ref(staffStorage, 'private/pilgrim_id.jpg')));
      await assertFails(getDownloadURL(ref(superStorage, 'private/pilgrim_id.jpg')));
      await assertFails(
        uploadBytes(ref(superStorage, 'private/direct.jpg'), new Uint8Array([1, 2]), { contentType: 'image/jpeg' })
      );
      await assertFails(getDownloadURL(ref(unauthStorage, 'crm_attachments/t1/doc.pdf')));
      await assertFails(
        uploadBytes(ref(staffStorage, 'crm_attachments/t1/new.pdf'), new Uint8Array([1, 2]), {
          contentType: 'application/pdf',
        })
      );
    });

    // Scenario 10: Operations allocations (buses, flights, hotels, groups, locks)
    await runScenario('S10', 'قواعد التخصيص والتشغيل والنقل والسكن (مسموحة للإشراف المكتبي والإدارة العامة ومرفوضة لغيرهم)', async () => {
      await assertSucceeds(
        setDoc(doc(officeDb, 'operational_buses/bus2'), { busNumber: 'B-02', seasonYear: '1448', capacity: 48 })
      );
      await assertSucceeds(
        setDoc(doc(officeDb, 'operational_flights/flt2'), { airline: 'طيران ناس', flightNumber: 'XY202', seasonYear: '1448', capacity: 180 })
      );
      await assertSucceeds(
        setDoc(doc(officeDb, 'operational_hotels/htl2'), { hotelName: 'فندق المدينة', location: 'المدينة المنورة', seasonYear: '1448', rooms: [] })
      );
      await assertSucceeds(
        setDoc(doc(officeDb, 'allocation_locks/lock2'), {
          resourceType: 'hotel_room',
          resourceKey: 'htl2:401',
          holderPilgrimIds: ['p1', 'p2'],
          capacity: 4,
        })
      );
      await assertFails(
        setDoc(doc(financeDb, 'allocation_locks/lock_fin'), {
          resourceType: 'hotel_room',
          resourceKey: 'htl2:402',
          holderPilgrimIds: ['p1'],
          capacity: 2,
        })
      );
      await assertFails(
        setDoc(doc(religiousDb, 'operational_groups/grp_rel'), {
          groupNumber: 'G9',
          name: 'مجموعة',
          seasonYear: '1448',
          capacity: 30,
        })
      );
    });

    // Scenario 11: Live Realtime Subscriptions (onSnapshot)
    await runScenario('S11', 'التحقق من التحديثات الفورية (onSnapshot): مسموحة للمصرح لهم ومرفوضة بـ permission-denied لغير المصرح لهم', async () => {
      // Unauthenticated listener on sensitive pilgrims MUST fail with permission-denied
      const unauthErr = await new Promise((resolve) => {
        const unsub = onSnapshot(
          doc(unauthDb, 'pilgrims/p1'),
          () => {
            unsub();
            resolve(null);
          },
          (err) => {
            unsub();
            resolve(err);
          }
        );
      });
      assert.ok(unauthErr && String(unauthErr.code || unauthErr.message).includes('permission-denied'));

      // Authorized SuperAdmin listener on pilgrims/p1 receives live mutation
      const seenValues = [];
      await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('Realtime snapshot timeout')), 4000);
        const unsub = onSnapshot(
          doc(superAdminDb, 'pilgrims/p1'),
          (snap) => {
            const val = snap.data()?.busSeat || '';
            seenValues.push(val);
            if (val === 'A12') {
              clearTimeout(timer);
              unsub();
              resolve();
            }
          },
          (err) => {
            clearTimeout(timer);
            unsub();
            reject(err);
          }
        );
        // Trigger live update from office staff
        setTimeout(() => {
          updateDoc(doc(officeDb, 'pilgrims/p1'), {
            nationalId: '1011111111',
            firstName: 'أحمد',
            busSeat: 'A12',
          }).catch(reject);
        }, 120);
      });
      assert.ok(seenValues.includes('A12'));
    });

    // Scenario 12: Auth lockouts & trusted devices isolation
    await runScenario('S12', 'عزل سجلات الحظر والأجهزة الموثوقة (auth_lockouts و trusted_devices)', async () => {
      await assertFails(getDoc(doc(officeDb, 'auth_lockouts/lock-user1')));
      await assertSucceeds(getDoc(doc(generalDb, 'auth_lockouts/lock-user1')));
      // Staff can read own trusted device, blocked from reading another staff's device
      await assertSucceeds(getDoc(doc(officeDb, 'trusted_devices/dev-office')));
      await assertFails(getDoc(doc(officeDb, 'trusted_devices/dev-general')));
      await assertSucceeds(getDoc(doc(generalDb, 'trusted_devices/dev-office')));
    });

    console.log(`\n🎉 ALL ${results.length}/${results.length} LIVE FIREBASE EMULATOR SECURITY SCENARIOS PASSED!\n`);
  } finally {
    await testEnv.cleanup();
  }
}

main().catch((err) => {
  console.error('\n❌ Live Firebase Emulator security test suite FAILED:', err);
  process.exit(1);
});
