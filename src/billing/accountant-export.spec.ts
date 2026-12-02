import {
  accountantBillKind,
  accountantCsvHeaderLine,
  accountantCsvHeaders,
  accountantCsvRecord,
  accountantExportFilename,
  accountantPaymentStatus,
  buildAccountantExportPipeline,
  categoryFromCreator,
  formatClinicDateTime,
  PHARMACY_TAX_COLUMNS,
  selectExportRow,
  splitPharmacyGst,
  type AccountantExportQuery,
  type AggregateExportBill,
} from './accountant-export';

const pharmacy = (
  overrides: Partial<AggregateExportBill> = {},
): AggregateExportBill => ({
  mrn: 'INV-01620',
  createdAt: new Date('2026-12-02T08:35:00.000Z'),
  billingCategory: 'Pharmacy',
  transactionType: 'Sale',
  items: [{ name: 'Paracetamol', quantity: 2, unitPrice: 810, total: 1620 }],
  cash: 1620,
  card: 0,
  upi: 0,
  discount: 0,
  roundOff: false,
  patientName: 'Asha',
  patientMrn: 'P-1',
  doctorUserName: 'Meera Nair',
  ...overrides,
});

const query = (
  overrides: Partial<AccountantExportQuery> = {},
): AccountantExportQuery => ({
  category: 'pharmacy',
  ...overrides,
});

const infer = (user: { role?: string } | null | undefined) =>
  categoryFromCreator(user);

describe('pharmacy GST split', () => {
  it('is 2.5 percent SGST, 2.5 percent CGST, and 5 percent GST of the paid amount', () => {
    const tax = splitPharmacyGst(1620);
    expect(tax.sgst).toBe((1620 * 2.5) / 100);
    expect(tax.cgst).toBe((1620 * 2.5) / 100);
    expect(tax.gst).toBe(tax.sgst + tax.cgst);
    expect(tax.gst).toBe((1620 * 5) / 100);
  });

  it('uses cash plus card plus UPI, not the net billed amount or the line total', () => {
    const row = selectExportRow(
      pharmacy({
        items: [{ name: 'Syrup', quantity: 1, unitPrice: 100.4, total: 100.4 }],
        cash: 40,
        card: 25,
        upi: 15,
        discount: 10,
        roundOff: true,
      }),
      query(),
      infer,
    );

    expect(row?.total).toBe(100.4);
    expect(row?.roundOff).toBe(0.4);
    expect(row?.net).toBe(100);
    expect(row?.paid).toBe(80);
    expect(row?.sgst).toBe((80 * 2.5) / 100);
    expect(row?.cgst).toBe((80 * 2.5) / 100);
    expect(row?.gst).toBe((80 * 5) / 100);
    expect(row?.sgst).not.toBe((100 * 2.5) / 100);
    expect(row?.sgst).not.toBe((100.4 * 2.5) / 100);
  });

  it('is zero when nothing was collected', () => {
    const row = selectExportRow(
      pharmacy({
        items: [{ name: 'Drops', quantity: 1, total: 354.76 }],
        cash: 0,
        card: 0,
        upi: 0,
      }),
      query(),
      infer,
    );
    expect(row?.net).toBe(354.76);
    expect(row?.paid).toBe(0);
    expect(row?.sgst).toBe(0);
    expect(row?.cgst).toBe(0);
    expect(row?.gst).toBe(0);
  });

  it('follows a non-integer paid amount', () => {
    const row = selectExportRow(
      pharmacy({
        items: [{ name: 'Drops', quantity: 1, total: 400 }],
        cash: 354.76,
      }),
      query(),
      infer,
    );
    expect(row?.sgst).toBe((354.76 * 2.5) / 100);
    expect(row?.cgst).toBe(row?.sgst);
    expect(row?.gst).toBe(row!.sgst + row!.cgst);
  });

  it('writes SGST, CGST, and GST 5% as their own columns', () => {
    const headers = accountantCsvHeaders('pharmacy');
    expect(headers).toEqual(expect.arrayContaining([...PHARMACY_TAX_COLUMNS]));
    expect(headers).toContain('GST 5% (INR)');
    const roundOff = headers.indexOf('Round Off (INR)');
    expect(headers.slice(roundOff + 1, roundOff + 4)).toEqual([
      ...PHARMACY_TAX_COLUMNS,
    ]);

    const row = selectExportRow(pharmacy(), query(), infer);
    const line = accountantCsvRecord('pharmacy', row!, 1);
    expect(line).toContain('40.50,40.50,81.00');
    expect(accountantCsvHeaderLine('pharmacy')).toContain('"SGST 2.5% (INR)"');
    expect(accountantCsvHeaderLine('pharmacy')).toContain('"CGST 2.5% (INR)"');
    expect(accountantCsvHeaderLine('pharmacy')).toContain('"GST 5% (INR)"');
  });

  it('leaves GST columns off reception and procedure files', () => {
    expect(accountantCsvHeaders('reception')).not.toEqual(
      expect.arrayContaining(PHARMACY_TAX_COLUMNS),
    );
    expect(accountantCsvHeaders('procedure')).not.toEqual(
      expect.arrayContaining(PHARMACY_TAX_COLUMNS),
    );
    for (const category of ['reception', 'procedure'] as const) {
      const joined = accountantCsvHeaders(category).join(',');
      expect(joined).not.toContain('SGST');
      expect(joined).not.toContain('CGST');
      expect(joined).not.toContain('GST');
    }
  });
});

describe('accountant export rows', () => {
  it('keeps pharmacy, reception, and procedure on their own files', () => {
    const bills: AggregateExportBill[] = [
      pharmacy(),
      pharmacy({
        mrn: 'REC-1',
        billingCategory: 'Reception',
        items: [{ name: 'Consultation Fee', quantity: 1, total: 200 }],
        cash: 200,
      }),
      pharmacy({
        mrn: 'PRO-1',
        billingCategory: 'Procedure',
        therapistName: 'Anita',
        items: [{ name: 'Abhyangam', quantity: 1, total: 400 }],
        cash: 400,
      }),
      pharmacy({
        mrn: 'LAB-1',
        billingCategory: 'Other',
        items: [{ name: 'CBC', quantity: 1, total: 300 }],
        cash: 300,
      }),
    ];

    const picked = (category: AccountantExportQuery['category']) =>
      bills
        .map((bill) => selectExportRow(bill, query({ category }), infer))
        .filter(Boolean)
        .map((row) => row?.invoiceNo);

    expect(picked('pharmacy')).toEqual(['INV-01620']);
    expect(picked('reception')).toEqual(['REC-1']);
    expect(picked('procedure')).toEqual(['PRO-1']);
  });

  it('treats a therapy session as procedure and does not tax it', () => {
    const row = selectExportRow(
      pharmacy({
        mrn: 'TH-1',
        billingCategory: undefined,
        note: 'Therapy session #3',
        therapistName: 'Anita',
        items: [{ name: 'Abhyangam', total: 1620 }],
      }),
      query({ category: 'procedure' }),
      infer,
    );
    expect(row?.kind).toBe('procedure');
    expect(row?.sgst).toBe(0);
    expect(row?.cgst).toBe(0);
    expect(row?.gst).toBe(0);
    expect(
      selectExportRow(
        pharmacy({ billingCategory: 'Pharmacy', therapistName: 'Anita' }),
        query(),
        infer,
      ),
    ).toBeNull();
  });

  it('copies a refund onto the original invoice category', () => {
    const receptionRefund = selectExportRow(
      pharmacy({
        mrn: 'RF-1',
        billingCategory: undefined,
        transactionType: 'Refund',
        items: [{ name: 'Refund - Consultation', total: 60 }],
        cash: 60,
        sourceBill: { billingCategory: 'Reception' },
      }),
      query({ category: 'reception' }),
      infer,
    );
    expect(receptionRefund?.kind).toBe('reception');
    expect(receptionRefund?.status).toBe('Refund');

    const pharmacyRefund = selectExportRow(
      pharmacy({
        billingCategory: 'Pharmacy',
        transactionType: 'Refund',
        items: [{ name: 'Refund - THERAPY OIL', total: 60 }],
        cash: 60,
      }),
      query(),
      infer,
    );
    expect(pharmacyRefund?.kind).toBe('pharmacy');
    expect(pharmacyRefund?.paid).toBe(60);
    expect(pharmacyRefund?.sgst).toBe(1.5);
    expect(pharmacyRefund?.cgst).toBe(1.5);
    expect(pharmacyRefund?.gst).toBe(3);
  });

  it('infers a legacy bill from the creator when it has no category', () => {
    const reception = selectExportRow(
      pharmacy({
        mrn: 'OLD-R',
        billingCategory: undefined,
        creatorRole: 'Receptionist',
        items: [{ name: 'Registration Fee', total: 50 }],
        cash: 50,
      }),
      query({ category: 'reception' }),
      infer,
    );
    expect(reception?.invoiceNo).toBe('OLD-R');

    expect(
      categoryFromCreator(
        { _id: 'lab-1', role: 'Pharmacy' },
        { labId: 'lab-1' },
      ),
    ).toBe('Other');
    expect(
      categoryFromCreator(
        { _id: 'desk-1', role: 'Doctor' },
        { receptionId: 'desk-1' },
      ),
    ).toBe('Reception');
  });

  it('applies doctor, payment status, therapist, and bill type filters', () => {
    const bill = pharmacy({ therapistName: '' });
    expect(
      selectExportRow(bill, query({ doctor: ['Meera Nair'] }), infer)
        ?.invoiceNo,
    ).toBe('INV-01620');
    expect(
      selectExportRow(bill, query({ doctor: ['Someone Else'] }), infer),
    ).toBeNull();
    expect(
      selectExportRow(bill, query({ status: 'Paid' }), infer),
    ).not.toBeNull();
    expect(
      selectExportRow(bill, query({ status: 'Unpaid' }), infer),
    ).toBeNull();
    expect(selectExportRow(bill, query({ method: 'UPI' }), infer)).toBeNull();
    expect(
      selectExportRow(bill, query({ billType: 'reception' }), infer),
    ).toBeNull();
    expect(
      selectExportRow(
        pharmacy({ billingCategory: 'Procedure', therapistName: 'Lata' }),
        query({ category: 'procedure', therapist: 'lata' }),
        infer,
      )?.therapist,
    ).toBe('Lata');
  });

  it('uses the visit doctor when the bill has none', () => {
    const row = selectExportRow(
      pharmacy({
        doctorUserName: undefined,
        doctor: '507f1f77bcf86cd799439011',
        visit: { doctorName: 'Arun Das' },
      }),
      query({ doctor: ['Arun Das'] }),
      infer,
    );
    expect(row?.doctor).toBe('Arun Das');
  });

  it('quotes patient text and formats the clinic date', () => {
    const row = selectExportRow(
      pharmacy({ patientName: 'Asha "R"' }),
      query(),
      infer,
    );
    const line = accountantCsvRecord('pharmacy', row!, 1);
    expect(
      line.startsWith('1,"INV-01620","02/12/26 02:05 PM","Asha ""R"""'),
    ).toBe(true);
    expect(formatClinicDateTime(new Date('2026-12-02T08:35:00.000Z'))).toBe(
      '02/12/26 02:05 PM',
    );
  });

  it('names the download for the clinic day', () => {
    expect(
      accountantExportFilename(
        'pharmacy',
        new Date('2026-12-02T20:30:00.000Z'),
      ),
    ).toBe('Hospital_Pharmacy_Billing_2026-12-03.csv');
  });

  it('matches the screen payment status for a partial bill', () => {
    expect(
      accountantPaymentStatus({
        transactionType: 'Sale',
        items: [{ total: 100 }],
        cash: 40,
      }),
    ).toBe('Partial');
    expect(accountantBillKind({ billingCategory: 'Reception' })).toBe(
      'reception',
    );
  });
});

describe('accountant export query', () => {
  it('filters date, payment method, search, and patient type in one pipeline', () => {
    const pipeline = buildAccountantExportPipeline({
      category: 'pharmacy',
      q: 'Asha (OPD)',
      method: 'Card',
      patientVisitor: 'new',
      startDate: '2026-12-01T00:00:00.000Z',
      endDate: '2026-12-02T23:59:59.999Z',
      doctor: ['Meera Nair'],
    });
    const encoded = JSON.stringify(pipeline);
    expect(pipeline[0]).toMatchObject({
      $match: {
        card: { $ne: 0 },
        createdAt: {
          $gte: new Date('2026-12-01T00:00:00.000Z'),
          $lte: new Date('2026-12-02T23:59:59.999Z'),
        },
      },
    });
    expect(encoded).toContain('patient.phoneNumber');
    expect(encoded).toContain('priorSaleCount');
    expect(encoded).toContain('"priorSaleCount":0');
    expect(encoded).not.toContain('"$limit":100000');
    expect(encoded).not.toContain('"$skip"');
    expect(pipeline.some((stage) => '$sort' in stage)).toBe(true);
    expect(pipeline.some((stage) => '$limit' in stage)).toBe(false);
  });

  it('skips the repeat-patient lookup when that filter is off', () => {
    const pipeline = buildAccountantExportPipeline({ category: 'reception' });
    expect(JSON.stringify(pipeline)).not.toContain('priorSales');
  });
});
