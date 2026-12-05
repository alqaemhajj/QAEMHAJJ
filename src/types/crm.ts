export type CrmTicketStatus =
  | 'جديد'
  | 'تم الاستلام'
  | 'قيد المعالجة'
  | 'بانتظار معلومات من الحاج'
  | 'محول إلى قسم آخر'
  | 'تم الحل'
  | 'مغلق';

export type CrmTicketPriority = 'عاجل' | 'مرتفع' | 'متوسط' | 'منخفض';

export type CrmDepartment =
  | 'مركز خدمة الحجاج'
  | 'الإدارة العامة'
  | 'الإشراف المكتبي'
  | 'الإشراف المالي'
  | 'مسؤول الطيران'
  | 'مسؤول النقل والحافلات'
  | 'مسؤول السكن'
  | 'الإشراف الديني'
  | 'الإشراف الثقافي';

export const CRM_STATUS_LIST: CrmTicketStatus[] = [
  'جديد',
  'تم الاستلام',
  'قيد المعالجة',
  'بانتظار معلومات من الحاج',
  'محول إلى قسم آخر',
  'تم الحل',
  'مغلق',
];

export const CRM_PRIORITY_LIST: CrmTicketPriority[] = [
  'عاجل',
  'مرتفع',
  'متوسط',
  'منخفض',
];

export const CRM_DEPARTMENTS_LIST: CrmDepartment[] = [
  'مركز خدمة الحجاج',
  'الإدارة العامة',
  'الإشراف المكتبي',
  'الإشراف المالي',
  'مسؤول الطيران',
  'مسؤول النقل والحافلات',
  'مسؤول السكن',
  'الإشراف الديني',
  'الإشراف الثقافي',
];

export interface CrmCategoryConfig {
  id: string;
  name: string;
  defaultDepartment: CrmDepartment;
  isActive: boolean;
  isComplaint?: boolean;
  order: number;
}

export interface CrmSlaRule {
  id: string;
  categoryId: string; // specific category id or 'all'
  priority: CrmTicketPriority;
  responseTargetHours: number;
  resolutionTargetHours: number;
  approvedByAdmin: boolean;
  approvedBy?: string;
  approvedAt?: string;
}

export interface CrmSettingsConfig {
  id: 'crm_config';
  categories: CrmCategoryConfig[];
  slaEnabled: boolean;
  slaRules: CrmSlaRule[];
  updatedAt: string;
  updatedBy?: string;
}

export interface CrmTicketAttachment {
  id: string;
  name: string;
  url: string;
  mimeType?: string;
  uploadedBy: string;
  uploadedAt: string;
}

export interface CrmTicketMessage {
  id: string;
  senderType: 'pilgrim' | 'staff' | 'system';
  senderName: string;
  senderRole?: string;
  body: string;
  attachments?: CrmTicketAttachment[];
  isInternalNote?: boolean;
  createdAt: string;
}

export interface CrmTransferRecord {
  id: string;
  fromDepartment: CrmDepartment;
  toDepartment: CrmDepartment;
  fromAssignee?: string;
  toAssignee?: string;
  transferredBy: string;
  reason: string;
  transferredAt: string;
}

export interface CrmEditRecord {
  id: string;
  editedBy: string;
  editedAt: string;
  field: string;
  previousValue: string;
  newValue: string;
}

export interface CrmTicket {
  id: string;
  ticketNumber: string; // e.g. SRV-1448-1001
  pilgrimId?: string;
  pilgrimNationalId: string;
  pilgrimName: string;
  pilgrimFileNumber: string;
  pilgrimMobile?: string;
  seasonYear: string;
  categoryId: string;
  categoryName: string;
  subject: string;
  description: string;
  priority: CrmTicketPriority;
  department: CrmDepartment;
  assignedToId?: string;
  assignedToName?: string;
  status: CrmTicketStatus;
  attachments: CrmTicketAttachment[];
  messages: CrmTicketMessage[];
  transferHistory: CrmTransferRecord[];
  editHistory?: CrmEditRecord[];
  // SLA snapshot (explicitly null/false unless configured & approved by admin)
  slaResponseTargetHours?: number | null;
  slaResolutionTargetHours?: number | null;
  slaPolicyApproved?: boolean;
  // Lifecycle timestamps
  firstResponseAt?: string;
  resolvedAt?: string;
  closedAt?: string;
  reopenedAt?: string;
  reopenCount?: number;
  // Pilgrim Satisfaction Rating
  serviceRating?: number; // 1..5
  serviceRatingComment?: string;
  ratedAt?: string;
  // Audit & optimistic concurrency version
  version?: number;
  createdByType: 'pilgrim' | 'staff';
  createdByName: string;
  createdAt: string;
  updatedAt: string;
}

export interface CrmSlaEvaluation {
  hasApprovedSla: boolean;
  responseTargetHours: number | null;
  resolutionTargetHours: number | null;
  responseBreached: boolean;
  resolutionBreached: boolean;
  isOverdue: boolean;
  overdueLabel?: string;
  elapsedHours: number;
}

export interface CrmMetricsSnapshot {
  totalTickets: number;
  newCount: number;
  receivedCount: number;
  inProgressCount: number;
  waitingPilgrimCount: number;
  transferredCount: number;
  resolvedCount: number;
  closedCount: number;
  urgentOpenCount: number;
  overdueCount: number;
  avgResponseHours: number | null;
  avgResponseLabel: string;
  avgResolutionHours: number | null;
  avgResolutionLabel: string;
  avgServiceRating: number | null;
  ratedTicketsCount: number;
  slaComplianceRate: number | null;
  byDepartment: Array<{
    department: CrmDepartment;
    total: number;
    open: number;
    resolved: number;
    overdue: number;
  }>;
  byCategory: Array<{
    categoryId: string;
    categoryName: string;
    isComplaint: boolean;
    total: number;
    open: number;
    resolved: number;
  }>;
  complaintReasons: Array<{
    reason: string;
    count: number;
    percentage: number;
  }>;
  byAgent: Array<{
    agentName: string;
    assignedCount: number;
    resolvedCount: number;
    overdueCount: number;
    avgRating: number | null;
  }>;
}
