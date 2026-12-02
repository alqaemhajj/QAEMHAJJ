import type { OfficialAdminRole } from '../types';

export type JourneySectionId =
  | 'personal'
  | 'contact'
  | 'booking'
  | 'finance'
  | 'documents'
  | 'transport'
  | 'housing'
  | 'group'
  | 'supervisor'
  | 'adminRequirements'
  | 'tasks'
  | 'serviceRequests'
  | 'adminNotes'
  | 'auditLog';

export type PilgrimJourneyStageId =
  | 'registered'
  | 'under_review'
  | 'booking_confirmed'
  | 'financial_pending'
  | 'logistics_prep'
  | 'ready_for_departure'
  | 'in_rituals'
  | 'completed'
  | 'cancelled_or_excluded';

export interface JourneyStageInfo {
  id: PilgrimJourneyStageId;
  label: string;
  stepIndex: number; // 1..6 (0 for cancelled/excluded)
  totalSteps: number;
  tone: 'amber' | 'sky' | 'emerald' | 'slate' | 'red';
}

export type JourneyDocumentStatus = 'pending' | 'submitted' | 'approved' | 'rejected';

export interface JourneyDocumentItem {
  id: string;
  key: string; // e.g., 'national_id', 'nusuk_permit', 'vaccination_cert', 'passport', 'personal_photo', 'custom_*'
  title: string;
  mandatory: boolean;
  status: JourneyDocumentStatus;
  fileUrl?: string;
  notes?: string;
  rejectionReason?: string;
  uploadedAt?: string;
  reviewedBy?: string;
  reviewedAt?: string;
}

export interface JourneyAdminRequirementItem {
  id: string;
  key: string;
  title: string;
  category: 'administrative' | 'health' | 'logistics' | 'religious' | 'financial';
  mandatory: boolean;
  completed: boolean;
  completedBy?: string;
  completedAt?: string;
  notes?: string;
}

export type JourneyTaskPriority = 'low' | 'medium' | 'high' | 'urgent';
export type JourneyTaskStatus = 'open' | 'in_progress' | 'done';

export interface JourneyTaskItem {
  id: string;
  title: string;
  description?: string;
  department: OfficialAdminRole;
  assigneeId?: string;
  assigneeName?: string;
  priority: JourneyTaskPriority;
  status: JourneyTaskStatus;
  dueDate?: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

export type JourneyServiceRequestStatus = 'open' | 'in_progress' | 'resolved' | 'closed';

export interface JourneyServiceRequestItem {
  id: string;
  ticketNumber: string;
  category: 'سكن' | 'نقل' | 'مالية' | 'مستندات' | 'إرشاد ديني' | 'استفسار عام' | 'شكوى';
  subject: string;
  description: string;
  priority: JourneyTaskPriority;
  status: JourneyServiceRequestStatus;
  assignedTo?: string;
  resolutionNote?: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  resolvedAt?: string;
}

export interface JourneyAdminNoteItem {
  id: string;
  content: string;
  department: OfficialAdminRole;
  visibility: 'all_staff' | 'department_only' | 'management_only';
  pinned?: boolean;
  authorId: string;
  authorName: string;
  createdAt: string;
}

export type JourneyTimelineCategory =
  | 'registration'
  | 'booking'
  | 'finance'
  | 'documents'
  | 'transport'
  | 'housing'
  | 'group_supervisor'
  | 'requirements'
  | 'tasks'
  | 'service_request'
  | 'notes'
  | 'system';

export interface JourneyTimelineEvent {
  id: string;
  timestamp: string;
  category: JourneyTimelineCategory;
  title: string;
  details?: string;
  actorName: string;
  actorRole?: string;
  source?: 'journey' | 'activity_log';
}

export interface PilgrimJourneyRecord {
  id: string; // matches pilgrim.id
  pilgrimId: string;
  seasonYear: string;
  documents: JourneyDocumentItem[];
  adminRequirements: JourneyAdminRequirementItem[];
  tasks: JourneyTaskItem[];
  serviceRequests: JourneyServiceRequestItem[];
  adminNotes: JourneyAdminNoteItem[];
  timeline: JourneyTimelineEvent[];
  updatedAt: string;
}

export type CompletenessCategoryKey =
  | 'basicData'
  | 'documents'
  | 'financial'
  | 'transport'
  | 'housing'
  | 'groupSupervisor'
  | 'adminRequirements';

export interface PackageRequirementTemplateItem {
  key: string;
  title: string;
  mandatory: boolean;
}

export interface PackageRequirementsProfile {
  profileKey: string; // packageId or fallback type key: 'air' | 'bus' | 'vip' | 'umrah' | 'default'
  label: string;
  requireBasicData: boolean;
  requireDocuments: boolean;
  requireFinancial: boolean;
  requireTransport: boolean;
  requireHousing: boolean;
  requireHousingMakkah: boolean;
  requireHousingMadinah: boolean;
  requireHousingMina: boolean;
  requireGroupAndSupervisor: boolean;
  requireAdminRequirements: boolean;
  mandatoryDocumentKeys: PackageRequirementTemplateItem[];
  mandatoryAdminRequirements: PackageRequirementTemplateItem[];
  updatedAt?: string;
  updatedBy?: string;
}

export interface JourneyRequirementsConfig {
  id: 'journey_requirements';
  profiles: Record<string, PackageRequirementsProfile>;
  updatedAt: string;
  updatedBy?: string;
}

export interface CompletenessCategoryScore {
  key: CompletenessCategoryKey;
  label: string;
  mandatory: boolean;
  completed: boolean;
  completedSubItems: number;
  totalSubItems: number;
  percentage: number;
  missingDetails: string[];
}

export interface JourneyCompletenessBreakdown {
  percentage: number; // 0..100 computed dynamically
  completedCategories: number;
  totalMandatoryCategories: number;
  completedSubItems: number;
  totalMandatorySubItems: number;
  categories: CompletenessCategoryScore[];
  missingSummary: string[];
  profileUsed: string;
}

export interface JourneySectionAccess {
  view: boolean;
  edit: boolean;
  approve?: boolean;
}

export interface JourneyAccessPolicy {
  role: OfficialAdminRole;
  isSuperAdmin: boolean;
  canSearchByNationalId: boolean;
  canSearchByMobile: boolean;
  canViewNationalId: boolean;
  canViewMobile: boolean;
  canViewEmail: boolean;
  canViewHealth: boolean;
  canViewFinancialDetails: boolean;
  canViewIdImage: boolean;
  canManageRequirementsConfig: boolean;
  sections: Record<JourneySectionId, JourneySectionAccess>;
}

export interface JourneySearchResultItem {
  id: string;
  fileNumber: string;
  fullName: string;
  seasonYear: string;
  selectedPackage: string;
  packageType: string;
  status: string;
  transport: string;
  groupNumber: string;
  groupName: string;
  assignedSupervisorName: string;
  nationalId?: string; // omitted/masked on server if caller lacks permission
  mobile?: string; // omitted/masked on server if caller lacks permission
  completenessPercentage: number;
  currentStage: JourneyStageInfo;
  openTasksCount: number;
  openServiceRequestsCount: number;
}

export interface PilgrimJourneyViewPayload {
  pilgrimId: string;
  fileNumber: string;
  seasonYear: string;
  pilgrim: Record<string, any>; // Server-filtered pilgrim projection (no unauthorized PII)
  matchedPackage: {
    id: string;
    title: string;
    type: string;
    price: string;
    transport: string;
    accommodationMakkah: string;
    accommodationMadinah: string;
    campMina: string;
  } | null;
  religiousGuide: {
    id: string;
    fullName: string;
    phone?: string;
    specialization?: string;
    marji?: string;
  } | null;
  record: PilgrimJourneyRecord;
  completeness: JourneyCompletenessBreakdown;
  currentStage: JourneyStageInfo;
  requirementsProfile: PackageRequirementsProfile;
  accessPolicy: JourneyAccessPolicy;
  availableSupervisors: Array<{
    id: string;
    fullName: string;
    role: string;
  }>;
  mergedTimeline: JourneyTimelineEvent[];
}
