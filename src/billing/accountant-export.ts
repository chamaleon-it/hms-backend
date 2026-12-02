/**
 * Accountant billing CSV export.
 *
 * Categories follow the billing screen: procedure includes therapy.
 * Pharmacy tax is a share of the paid amount (cash + card + UPI):
 * SGST = paid × 2.5%, CGST = paid × 2.5%, GST = SGST + CGST = paid × 5%.
 * Line totals, round-off, discount, and the net billed amount are not the base.
 */

export type AccountantExportCategory = 'pharmacy' | 'reception' | 'procedure';
export type AccountantBillKind =
  'pharmacy' | 'procedure' | 'reception' | 'other';
export type AccountantPaymentStatus =
  'Paid' | 'Partial' | 'Unpaid' | 'Refund' | 'Return';
export type InferredBillingCategory = 'Pharmacy' | 'Reception' | 'Other';

export type AccountantExportQuery = {
  category: AccountantExportCategory;
  q?: string;
  method?: 'Cash' | 'Card' | 'UPI';
  status?: 'Paid' | 'Partial' | 'Unpaid';
  startDate?: Date | string;
  endDate?: Date | string;
  patientVisitor?: 'new' | 'existing';
  doctor?: string[];
  therapist?: string;
  billType?: 'pharmacy' | 'procedure' | 'reception' | 'other';
};

type NamedItem = {
  name?: unknown;
  quantity?: number;
  unitPrice?: number;
  total?: number;
  batchNumber?: unknown;
  expiryDate?: unknown;
  generic?: unknown;
};

type KindBill = {
  billingCategory?: string;
  therapistName?: string;
  note?: string;
  items?: NamedItem[];
  transactionType?: string;
  user?: { role?: string };
  creator?: { role?: string };
  cash?: number;
  card?: number;
  upi?: number;
  discount?: number;
  roundOff?: boolean;
};

const CLINIC_TIME_ZONE = 'Asia/Kolkata';
const SESSION_NOTE = /^\s*(therapy|procedure)\s+session\s+#\s*\d+\s*$/i;

const NON_MEDICINE_KEYWORDS = [
  'consultation',
  'consulting',
  'doctor fee',
  'opd',
  'ipd',
  'registration',
  'token',
  'ncf',
  'lab',
  'laboratory',
  'investigation',
  'test',
  'blood',
  'ecg',
  'x-ray',
  'xray',
  'ct scan',
  'mri',
  'scan',
  'ultrasound',
  'usg',
  'therapy',
  'therapies',
  'procedure',
  'procedures',
  'procedural',
  'treatment',
  'fasad',
  'agni karma',
  'agnikarma',
  'steam bath',
  'swedana',
  'swedanam',
  'kizhi',
  'elakizhi',
  'podikizhi',
  'njavarakizhi',
  'abhyangam',
  'abhyanga',
  'shirodhara',
  'takradhara',
  'ksheeradhara',
  'dhara',
  'vasti',
  'basti',
  'kativasti',
  'januvasti',
  'greevavasti',
  'matravasti',
  'nasya',
  'nasyam',
  'raktamokshana',
  'udvarthanam',
  'udvartana',
  'pizhichil',
  'thalam',
  'talam',
  'lepanam',
  'lepa',
  'tarpanam',
  'tarpana',
  'pichu',
  'karna poorana',
  'karnapooranam',
  'acupuncture',
  'panchakarma',
  'cupping',
  'hijama',
  'moxibustion',
  'varmam',
  'varma',
  'physio',
  'physiotherapy',
  'massage',
  'refund',
  'return',
];

const DOCTOR_PLACEHOLDERS = new Set([
  '',
  '-',
  '—',
  'self',
  'doctor',
  'n/a',
  'na',
]);

const COLUMNS_BEFORE_TAX = [
  'Sl No',
  'Invoice No',
  'Date & Time',
  'Patient Name',
  'Patient MRN',
  'Doctor',
  'Therapist',
  'Items Count',
  'Items Detail',
  'Total (INR)',
  'Round Off (INR)',
];

export const PHARMACY_TAX_COLUMNS = [
  'SGST 2.5% (INR)',
  'CGST 2.5% (INR)',
  'GST 5% (INR)',
];

const COLUMNS_AFTER_TAX = [
  'Discount (INR)',
  'Paid Amount (INR)',
  'Cash (INR)',
  'Card (INR)',
  'UPI (INR)',
  'Due Amount (INR)',
  'Status',
  'Transaction Type',
];

export type ExportUser = { _id?: unknown; role?: string } | null | undefined;

export type ExportHouseIds = {
  labId?: string;
  pharmacyId?: string;
  receptionId?: string;
};

type ExportVisit = {
  therapistName?: string;
  doctorName?: string;
  doctor?: unknown;
  doctorUserName?: string;
};

type ExportSource = {
  billingCategory?: string;
  therapistName?: string;
  note?: string;
  creator?: ExportUser;
  visit?: ExportVisit;
};

export type AggregateExportBill = {
  mrn?: string;
  createdAt?: Date | string;
  billingCategory?: string;
  therapistName?: string;
  note?: string;
  transactionType?: string;
  items?: NamedItem[];
  cash?: number;
  card?: number;
  upi?: number;
  discount?: number;
  roundOff?: boolean;
  patientName?: string;
  patientMrn?: string;
  creatorRole?: string;
  creatorId?: unknown;
  doctor?: unknown;
  doctorUserName?: string;
  patientDoctorName?: string;
  visit?: ExportVisit;
  sourceBill?: ExportSource;
};

export type AccountantCsvValues = {
  invoiceNo: string;
  createdAt: Date;
  patientName: string;
  patientMrn: string;
  doctor: string;
  therapist: string;
  itemsCount: number;
  itemsDetail: string;
  total: number;
  roundOff: number;
  net: number;
  sgst: number;
  cgst: number;
  gst: number;
  discount: number;
  paid: number;
  cash: number;
  card: number;
  upi: number;
  due: number;
  status: AccountantPaymentStatus;
  transactionType: string;
  kind: AccountantBillKind;
};

/**
 * Pharmacy CSV tax on money collected (cash + card + UPI).
 * SGST = paid × 2.5 / 100, CGST = paid × 2.5 / 100, GST = SGST + CGST.
 */
export function splitPharmacyGst(paid: number): {
  sgst: number;
  cgst: number;
  gst: number;
} {
  const amount = Number.isFinite(paid) ? paid : 0;
  const sgst = (amount * 2.5) / 100;
  const cgst = (amount * 2.5) / 100;
  return { sgst, cgst, gst: sgst + cgst };
}

export function fractionalRoundOff(amount: number): number {
  const parts = amount.toString().split('.');
  return parts[1] ? Number('0.' + parts[1]) : 0;
}

export function billAmounts(bill: {
  items?: { total?: number }[];
  roundOff?: boolean;
  cash?: number;
  card?: number;
  upi?: number;
  discount?: number;
}) {
  const total = (bill.items || []).reduce(
    (sum, item) => sum + (Number(item.total) || 0),
    0,
  );
  const roundOff = bill.roundOff ? fractionalRoundOff(total) : 0;
  const net = Math.max(0, total - roundOff);
  const cash = Number(bill.cash) || 0;
  const card = Number(bill.card) || 0;
  const upi = Number(bill.upi) || 0;
  const discount = Number(bill.discount) || 0;
  const paid = cash + card + upi;
  const due = Math.max(0, net - (paid + discount));
  return { total, roundOff, net, cash, card, upi, discount, paid, due };
}

function asText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean')
    return String(value);
  return '';
}

function idText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object' || !('toHexString' in value)) {
    return '';
  }
  const readHex = (value as { toHexString?: unknown }).toHexString;
  if (typeof readHex !== 'function') return '';
  const text: unknown = (readHex as () => unknown).call(value);
  return typeof text === 'string' ? text : '';
}

export function itemDisplayName(
  item: { name?: unknown } | null | undefined,
): string {
  if (!item || item.name == null) return '';
  if (typeof item.name === 'string') return item.name;
  if (typeof item.name === 'object' && 'name' in item.name) {
    return asText(item.name.name);
  }
  return '';
}

function isMedicineItem(item: NamedItem | null | undefined): boolean {
  if (!item) return false;
  if (
    typeof item.name === 'object' &&
    item.name !== null &&
    ('_id' in item.name || 'name' in item.name)
  ) {
    return true;
  }
  const name = itemDisplayName(item).toLowerCase().trim();
  if (!name) return false;
  return !NON_MEDICINE_KEYWORDS.some((keyword) => name.includes(keyword));
}

function hasMedicineItems(items?: NamedItem[]): boolean {
  return (items || []).some((item) => isMedicineItem(item));
}

function isReceptionFeeBill(bill: KindBill | null | undefined): boolean {
  if (!bill) return false;
  const note = String(bill.note || '').toLowerCase();
  const names = (bill.items || []).map((item) =>
    itemDisplayName(item).toLowerCase(),
  );
  if (
    note.includes('consultation') ||
    note.includes('reception') ||
    note.includes('registration') ||
    note.includes('ncf') ||
    note.includes('refund')
  ) {
    return true;
  }
  if (names.length === 0) return true;
  return names.some(
    (name) =>
      name.includes('consultation') ||
      name.includes('registration') ||
      name.includes('ncf') ||
      name.includes('refund') ||
      name.includes('fee') ||
      name.includes('opd') ||
      name.includes('doctor') ||
      name.includes('token'),
  );
}

function getBillType(
  bill: KindBill,
): 'therapy' | 'procedure' | 'reception' | 'other' {
  if (
    bill.billingCategory === 'Procedure' ||
    String(bill.therapistName || '').trim()
  ) {
    return 'procedure';
  }
  if (bill.billingCategory === 'Reception') return 'reception';
  if (bill.billingCategory === 'Pharmacy' || bill.billingCategory === 'Other') {
    return 'other';
  }
  if (SESSION_NOTE.test(String(bill.note || ''))) return 'procedure';

  const note = String(bill.note || '').toLowerCase();
  const names = (bill.items || []).map((item) =>
    itemDisplayName(item).toLowerCase(),
  );
  const reception =
    bill.transactionType === 'Refund' ||
    bill.transactionType === 'Return' ||
    note.includes('consultation') ||
    note.includes('reception') ||
    note.includes('registration') ||
    note.includes('ncf') ||
    note.includes('refund') ||
    names.length === 0 ||
    names.some(
      (name) =>
        name.includes('consultation') ||
        name.includes('registration') ||
        name.includes('ncf') ||
        name.includes('refund') ||
        name.includes('fee') ||
        name.includes('opd') ||
        name.includes('doctor') ||
        name.includes('token'),
    );
  return reception ? 'reception' : 'other';
}

/** Same categories as the accountant billing screen. */
export function accountantBillKind(
  bill: KindBill | null | undefined,
): AccountantBillKind {
  if (!bill) return 'other';
  if (
    bill.billingCategory === 'Procedure' ||
    String(bill.therapistName || '').trim()
  ) {
    return 'procedure';
  }
  if (bill.billingCategory === 'Pharmacy') return 'pharmacy';
  if (bill.billingCategory === 'Reception') return 'reception';
  if (bill.billingCategory === 'Other') return 'other';

  const type = getBillType(bill);
  if (type === 'therapy' || type === 'procedure') return 'procedure';

  const role = String(
    bill.user?.role || bill.creator?.role || '',
  ).toLowerCase();
  if (role.includes('pharmacy')) return 'pharmacy';
  if (role.includes('reception')) return 'reception';
  if (bill.transactionType === 'Refund' || bill.transactionType === 'Return') {
    return 'pharmacy';
  }

  const reception = isReceptionFeeBill(bill);
  const medicine = hasMedicineItems(bill.items);
  if (medicine && !reception) return 'pharmacy';
  if (reception || type === 'reception') return 'reception';
  if (medicine) return 'pharmacy';
  return 'other';
}

export function accountantPaymentStatus(
  bill: KindBill | null | undefined,
): AccountantPaymentStatus {
  if (!bill) return 'Unpaid';
  const names = (bill.items || []).map((item) =>
    itemDisplayName(item).toLowerCase(),
  );
  if (
    bill.transactionType === 'Refund' ||
    names.some((name) => name.includes('refund'))
  ) {
    return 'Refund';
  }
  if (bill.transactionType === 'Return') return 'Return';

  const amounts = billAmounts(bill);
  const covered = amounts.paid + amounts.discount;
  if (amounts.net - covered <= 0.01) return 'Paid';
  if (covered <= 0.01) return 'Unpaid';
  return 'Partial';
}

export function categoryFromCreator(
  user: ExportUser,
  house: ExportHouseIds = {},
): InferredBillingCategory {
  const id = idText(user?._id);
  if (house.labId && id === String(house.labId)) return 'Other';
  if (house.receptionId && id === String(house.receptionId)) return 'Reception';
  if (house.pharmacyId && id === String(house.pharmacyId)) return 'Pharmacy';

  const role = String(user?.role || '').toLowerCase();
  if (role.includes('lab') || role.includes('technician')) return 'Other';
  if (role.includes('reception')) return 'Reception';
  return 'Pharmacy';
}

function cleanTherapist(value: unknown): string {
  const name = asText(value).trim();
  if (!name || name === '-') return '';
  return name;
}

function displayDoctorName(value: unknown): string {
  if (value == null) return '';
  if (typeof value === 'string') {
    const text = value.trim().replace(/\s+/g, ' ');
    if (!text || DOCTOR_PLACEHOLDERS.has(text.toLowerCase())) return '';
    if (/^[a-f0-9]{24}$/i.test(text)) return '';
    return text;
  }
  if (typeof value === 'object') {
    return displayDoctorName((value as { name?: unknown }).name);
  }
  return '';
}

function exportDoctorName(doc: AggregateExportBill): string {
  const direct =
    displayDoctorName(doc.doctorUserName) ||
    displayDoctorName(doc.doctor) ||
    displayDoctorName(doc.visit?.doctorUserName) ||
    displayDoctorName(doc.visit?.doctorName) ||
    displayDoctorName(doc.visit?.doctor) ||
    displayDoctorName(doc.patientDoctorName);
  return direct;
}

function sourceTherapist(source: ExportSource | null | undefined): string {
  return (
    cleanTherapist(source?.therapistName) ||
    cleanTherapist(source?.visit?.therapistName)
  );
}

function isSession(note: unknown): boolean {
  return typeof note === 'string' && SESSION_NOTE.test(note);
}

/**
 * Fill a missing category the way the billing list does before the screen
 * classifies the row: the original invoice for a refund, otherwise a
 * therapy or procedure session, otherwise the creator's desk.
 */
export function resolveExportCategory(
  doc: AggregateExportBill,
  therapistName: string,
  infer: (user: ExportUser) => InferredBillingCategory,
): string | undefined {
  if (doc.billingCategory) return doc.billingCategory;

  const refund =
    doc.transactionType === 'Refund' || doc.transactionType === 'Return';
  const source = refund ? doc.sourceBill : undefined;
  if (source) {
    if (source.billingCategory) return source.billingCategory;
    if (sourceTherapist(source) || isSession(source.note)) return 'Procedure';
    return infer(source.creator);
  }
  if (therapistName || isSession(doc.note)) return 'Procedure';
  return infer({ _id: doc.creatorId, role: doc.creatorRole });
}

function itemsDetail(items: NamedItem[] | undefined): string {
  return (items || [])
    .map((item) => {
      const quantity = item.quantity || 1;
      const price = item.unitPrice || item.total;
      return `${itemDisplayName(item)} (${quantity}x ${price})`;
    })
    .join('; ');
}

function matchesDoctor(name: string, selected: string[] | undefined): boolean {
  if (!selected || selected.length === 0) return true;
  const key = name.trim().toLowerCase();
  if (!key) return false;
  return selected.some((item) => item.trim().toLowerCase() === key);
}

function matchesMethod(
  method: AccountantExportQuery['method'],
  amounts: { cash: number; card: number; upi: number },
): boolean {
  if (!method) return true;
  if (method === 'Cash') return amounts.cash !== 0;
  if (method === 'Card') return amounts.card !== 0;
  return amounts.upi !== 0;
}

export function selectExportRow(
  doc: AggregateExportBill,
  query: AccountantExportQuery,
  infer: (user: ExportUser) => InferredBillingCategory,
): AccountantCsvValues | null {
  const therapist =
    cleanTherapist(doc.therapistName) ||
    cleanTherapist(doc.visit?.therapistName) ||
    (doc.transactionType === 'Refund' || doc.transactionType === 'Return'
      ? sourceTherapist(doc.sourceBill)
      : '');
  const billingCategory = resolveExportCategory(doc, therapist, infer);
  const prepared: KindBill = {
    billingCategory,
    therapistName: therapist,
    note: doc.note,
    items: doc.items,
    transactionType: doc.transactionType,
    creator: { role: doc.creatorRole },
    cash: doc.cash,
    card: doc.card,
    upi: doc.upi,
    discount: doc.discount,
    roundOff: doc.roundOff,
  };
  const kind = accountantBillKind(prepared);
  if (kind !== query.category) return null;
  if (query.billType && kind !== query.billType) return null;

  const wantedTherapist = String(query.therapist || '')
    .trim()
    .toLowerCase();
  if (wantedTherapist && therapist.toLowerCase() !== wantedTherapist)
    return null;

  const amounts = billAmounts(prepared);
  if (!matchesMethod(query.method, amounts)) return null;

  const status = accountantPaymentStatus(prepared);
  if (query.status && status !== query.status) return null;

  const doctor = exportDoctorName(doc);
  if (!matchesDoctor(doctor, query.doctor)) return null;

  const tax =
    kind === 'pharmacy'
      ? splitPharmacyGst(amounts.paid)
      : { sgst: 0, cgst: 0, gst: 0 };
  const createdAt = doc.createdAt ? new Date(doc.createdAt) : new Date(0);

  return {
    invoiceNo: doc.mrn || '',
    createdAt,
    patientName: doc.patientName || '',
    patientMrn: doc.patientMrn || '',
    doctor,
    therapist,
    itemsCount: doc.items?.length || 0,
    itemsDetail: itemsDetail(doc.items),
    total: amounts.total,
    roundOff: amounts.roundOff,
    net: amounts.net,
    sgst: tax.sgst,
    cgst: tax.cgst,
    gst: tax.gst,
    discount: amounts.discount,
    paid: amounts.paid,
    cash: amounts.cash,
    card: amounts.card,
    upi: amounts.upi,
    due: amounts.due,
    status,
    transactionType: doc.transactionType || 'Sale',
    kind,
  };
}

export function accountantCsvHeaders(
  category: AccountantExportCategory,
): string[] {
  if (category === 'pharmacy') {
    return [
      ...COLUMNS_BEFORE_TAX,
      ...PHARMACY_TAX_COLUMNS,
      ...COLUMNS_AFTER_TAX,
    ];
  }
  return [...COLUMNS_BEFORE_TAX, ...COLUMNS_AFTER_TAX];
}

export function formatClinicDateTime(date: Date): string {
  if (Number.isNaN(date.getTime())) return '';
  const parts = new Intl.DateTimeFormat('en-IN', {
    timeZone: CLINIC_TIME_ZONE,
    day: '2-digit',
    month: '2-digit',
    year: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  }).formatToParts(date);
  const read = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value || '';
  return `${read('day')}/${read('month')}/${read('year')} ${read('hour')}:${read('minute')} ${read('dayPeriod').toUpperCase()}`;
}

function moneyCell(value: number): string {
  return (Number.isFinite(value) ? value : 0).toFixed(2);
}

function textCell(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

export function accountantCsvRecord(
  category: AccountantExportCategory,
  row: AccountantCsvValues,
  index: number,
): string {
  const cells = [
    String(index),
    textCell(row.invoiceNo),
    textCell(formatClinicDateTime(row.createdAt)),
    textCell(row.patientName),
    textCell(row.patientMrn),
    textCell(row.doctor),
    textCell(row.therapist),
    String(row.itemsCount),
    textCell(row.itemsDetail),
    moneyCell(row.total),
    moneyCell(row.roundOff),
  ];
  if (category === 'pharmacy') {
    cells.push(moneyCell(row.sgst), moneyCell(row.cgst), moneyCell(row.gst));
  }
  cells.push(
    moneyCell(row.discount),
    moneyCell(row.paid),
    moneyCell(row.cash),
    moneyCell(row.card),
    moneyCell(row.upi),
    moneyCell(row.due),
    textCell(row.status),
    textCell(row.transactionType),
  );
  return cells.join(',');
}

export function accountantCsvHeaderLine(
  category: AccountantExportCategory,
): string {
  return accountantCsvHeaders(category)
    .map((header) => textCell(header))
    .join(',');
}

export function accountantExportFilename(
  category: AccountantExportCategory,
  now = new Date(),
): string {
  const day = new Intl.DateTimeFormat('en-CA', {
    timeZone: CLINIC_TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
  const label = category.charAt(0).toUpperCase() + category.slice(1);
  return `Hospital_${label}_Billing_${day}.csv`;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function buildAccountantExportPipeline(
  query: AccountantExportQuery,
): Record<string, unknown>[] {
  const pipeline: Record<string, unknown>[] = [];
  const match: Record<string, unknown> = {};

  if (query.startDate || query.endDate) {
    const createdAt: Record<string, Date> = {};
    if (query.startDate) createdAt.$gte = new Date(query.startDate);
    if (query.endDate) createdAt.$lte = new Date(query.endDate);
    match.createdAt = createdAt;
  }
  if (query.method === 'Cash') match.cash = { $ne: 0 };
  if (query.method === 'Card') match.card = { $ne: 0 };
  if (query.method === 'UPI') match.upi = { $ne: 0 };
  if (Object.keys(match).length > 0) pipeline.push({ $match: match });

  pipeline.push(
    {
      $lookup: {
        from: 'patients',
        localField: 'patient',
        foreignField: '_id',
        as: 'patient',
      },
    },
    { $unwind: { path: '$patient', preserveNullAndEmptyArrays: true } },
  );

  const search = query.q?.trim();
  if (search) {
    const pattern = new RegExp(escapeRegex(search), 'i');
    pipeline.push({
      $match: {
        $or: [
          { mrn: pattern },
          { 'patient.name': pattern },
          { 'patient.mrn': pattern },
          { 'patient.phoneNumber': pattern },
        ],
      },
    });
  }

  if (query.patientVisitor === 'new' || query.patientVisitor === 'existing') {
    pipeline.push(
      {
        $lookup: {
          from: 'billings',
          let: { pid: '$patient._id', billDate: '$createdAt', billId: '$_id' },
          pipeline: [
            {
              $match: {
                $expr: {
                  $and: [
                    { $eq: ['$patient', '$$pid'] },
                    { $eq: ['$transactionType', 'Sale'] },
                    { $ne: ['$_id', '$$billId'] },
                    { $lt: ['$createdAt', '$$billDate'] },
                  ],
                },
              },
            },
            { $limit: 1 },
            { $project: { _id: 1 } },
          ],
          as: 'priorSales',
        },
      },
      { $addFields: { priorSaleCount: { $size: '$priorSales' } } },
      {
        $match:
          query.patientVisitor === 'new'
            ? { priorSaleCount: 0 }
            : { priorSaleCount: { $gt: 0 } },
      },
    );
  }

  pipeline.push(
    {
      $lookup: {
        from: 'users',
        localField: 'user',
        foreignField: '_id',
        as: 'creator',
      },
    },
    { $unwind: { path: '$creator', preserveNullAndEmptyArrays: true } },
    {
      $lookup: {
        from: 'users',
        localField: 'doctor',
        foreignField: '_id',
        as: 'doctorUser',
      },
    },
    {
      $lookup: {
        from: 'users',
        localField: 'patient.doctor',
        foreignField: '_id',
        as: 'patientDoctor',
      },
    },
    {
      $lookup: {
        from: 'treatments',
        let: { billId: '$_id' },
        pipeline: [
          {
            $match: {
              $expr: {
                $and: [
                  { $eq: ['$bill', '$$billId'] },
                  { $ne: ['$isDeleted', true] },
                ],
              },
            },
          },
          { $limit: 1 },
          {
            $lookup: {
              from: 'users',
              localField: 'doctor',
              foreignField: '_id',
              as: 'doctorUser',
            },
          },
          {
            $project: {
              therapistName: 1,
              doctorName: 1,
              doctor: 1,
              doctorUserName: { $arrayElemAt: ['$doctorUser.name', 0] },
            },
          },
        ],
        as: 'visit',
      },
    },
    {
      $addFields: {
        resolvedSourceMrn: {
          $cond: [
            { $in: ['$transactionType', ['Refund', 'Return']] },
            {
              $cond: [
                {
                  $gt: [{ $strLenCP: { $ifNull: ['$salesMRN', ''] } }, 0],
                },
                '$salesMRN',
                {
                  $ifNull: [
                    {
                      $arrayElemAt: [
                        {
                          $getField: {
                            field: 'captures',
                            input: {
                              $regexFind: {
                                input: { $ifNull: ['$note', ''] },
                                regex: 'Invoice\\s+([A-Z0-9-]+)',
                                options: 'i',
                              },
                            },
                          },
                        },
                        0,
                      ],
                    },
                    '',
                  ],
                },
              ],
            },
            '',
          ],
        },
      },
    },
    {
      $lookup: {
        from: 'billings',
        let: { sourceMrn: '$resolvedSourceMrn' },
        pipeline: [
          {
            $match: {
              $expr: {
                $and: [
                  { $gt: [{ $strLenCP: { $ifNull: ['$$sourceMrn', ''] } }, 0] },
                  { $eq: ['$mrn', '$$sourceMrn'] },
                ],
              },
            },
          },
          { $limit: 1 },
          {
            $lookup: {
              from: 'users',
              localField: 'user',
              foreignField: '_id',
              as: 'creator',
            },
          },
          {
            $lookup: {
              from: 'treatments',
              let: { sourceId: '$_id' },
              pipeline: [
                {
                  $match: {
                    $expr: {
                      $and: [
                        { $eq: ['$bill', '$$sourceId'] },
                        { $ne: ['$isDeleted', true] },
                      ],
                    },
                  },
                },
                { $limit: 1 },
                { $project: { therapistName: 1 } },
              ],
              as: 'visit',
            },
          },
          {
            $project: {
              billingCategory: 1,
              therapistName: 1,
              note: 1,
              creator: { $arrayElemAt: ['$creator', 0] },
              visit: { $arrayElemAt: ['$visit', 0] },
            },
          },
        ],
        as: 'sourceBill',
      },
    },
    {
      $project: {
        mrn: 1,
        createdAt: 1,
        billingCategory: 1,
        therapistName: 1,
        note: 1,
        transactionType: 1,
        cash: 1,
        card: 1,
        upi: 1,
        discount: 1,
        roundOff: 1,
        salesMRN: 1,
        doctor: 1,
        creatorRole: '$creator.role',
        creatorId: '$creator._id',
        doctorUserName: { $arrayElemAt: ['$doctorUser.name', 0] },
        patientName: '$patient.name',
        patientMrn: '$patient.mrn',
        patientDoctorName: { $arrayElemAt: ['$patientDoctor.name', 0] },
        visit: { $arrayElemAt: ['$visit', 0] },
        sourceBill: { $arrayElemAt: ['$sourceBill', 0] },
        items: {
          $map: {
            input: { $ifNull: ['$items', []] },
            as: 'item',
            in: {
              name: '$$item.name',
              quantity: '$$item.quantity',
              unitPrice: '$$item.unitPrice',
              total: '$$item.total',
            },
          },
        },
      },
    },
    { $sort: { createdAt: -1, mrn: -1 } },
  );

  return pipeline;
}
