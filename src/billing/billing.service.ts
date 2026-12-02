import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { CreateBillingDto } from './dto/create-billing.dto';
import { UpdateBillingDto } from './dto/update-billing.dto';
import { InjectModel } from '@nestjs/mongoose';
import { Billing } from './schemas/billing.schema';
import mongoose, { Model } from 'mongoose';
import { GetBillisDto } from './dto/get-bills.dto';
import { AddBillingItemDto } from './dto/add-billing-item.dto';
import { BillingItem } from './schemas/billingItem.schema';
import { GetBillingItemDto } from './dto/get-billing-item.dto';
import { UsersService } from 'src/users/users.service';
import { AddPaymentDto } from './dto/add-payment.dto';
import { MarkAsPaidDto } from './dto/mark-as-paind.dto';
import { Order, PaymentStatus } from 'src/pharmacy/orders/schemas/order.schema';
import { UpdateBillingItemDto } from './dto/update-billing-item.dto';
import { GetBillDropdownDto } from './dto/get-bill-dropdown.dto';

import { AccountsService } from 'src/accounts/accounts.service';
import { displayDoctorName, pickVisitDoctor } from './session-doctor';
import {
  ExpenseCategory,
  IncomeCategory,
  PaymentMethod,
  SourceModule,
  TransactionType,
} from 'src/accounts/enums/account-transaction.enum';
import {
  TallyLedgerGroup,
  isSeparateNcfPayment,
  ledgerGroupForCategory,
  therapyCostCentre,
} from 'src/accounts/ledger-group';

import configuration from 'src/config/configuration';
import { resolveSaleLine } from 'src/pharmacy/sale-line';
import { pharmacySaleReceipts } from './pharmacy-receipt';
import type { Response } from 'express';
import { ExportAccountantBillingDto } from './dto/export-accountant-billing.dto';
import {
  accountantCsvHeaderLine,
  accountantCsvRecord,
  accountantExportFilename,
  buildAccountantExportPipeline,
  categoryFromCreator,
  selectExportRow,
  type AggregateExportBill,
  type ExportUser,
} from './accountant-export';

@Injectable()
export class BillingService {
  constructor(
    @InjectModel(Billing.name) private billingModel: Model<Billing>,
    @InjectModel(BillingItem.name) private billingItemModel: Model<BillingItem>,
    @InjectModel(Order.name) private orderModel: Model<Order>,
    private readonly usersService: UsersService,
    private readonly accountsService: AccountsService,
  ) {}

  private normalizeDoctorValue(value: unknown): mongoose.Types.ObjectId | null {
    if (
      value === undefined ||
      value === null ||
      value === '' ||
      value === 'Self' ||
      value === 'self' ||
      value === '-'
    ) {
      return null;
    }

    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (!trimmed || trimmed === 'Self' || trimmed === 'self' || trimmed === '-') {
        return null;
      }

      return mongoose.isValidObjectId(trimmed)
        ? new mongoose.Types.ObjectId(trimmed)
        : null;
    }

    if (value instanceof mongoose.Types.ObjectId) {
      return value;
    }

    return null;
  }

  private async determineSourceModule(userId: any): Promise<SourceModule> {
    if (!userId || !mongoose.isValidObjectId(userId)) {
      return SourceModule.Pharmacy;
    }

    const uIdStr = userId.toString();
    const config = configuration();
    if (
      config.in_house_lab_id &&
      uIdStr === config.in_house_lab_id.toString()
    ) {
      return SourceModule.Lab;
    }
    if (
      config.in_house_pharmacy_id &&
      uIdStr === config.in_house_pharmacy_id.toString()
    ) {
      return SourceModule.Pharmacy;
    }
    if (
      config.in_house_reception_id &&
      uIdStr === config.in_house_reception_id.toString()
    ) {
      return SourceModule.Reception;
    }

    try {
      const user = await this.usersService.getUserById(userId);
      if (!user || !user.role) {
        return SourceModule.Pharmacy;
      }

      const role = String(user.role).toLowerCase();
      if (role.includes('doctor')) return SourceModule.Doctor;
      if (role.includes('pharmacy') || role.includes('pharmacist'))
        return SourceModule.Pharmacy;
      if (role.includes('lab') || role.includes('technician'))
        return SourceModule.Lab;
      if (role.includes('reception') || role.includes('receptionist'))
        return SourceModule.Reception;

      return SourceModule.Pharmacy;
    } catch {
      return SourceModule.Pharmacy;
    }
  }

  private async generateUniqueMRN(prefix: string): Promise<string> {
    const prefixWithHyphen = prefix.endsWith('-') ? prefix : `${prefix}-`;
    const lastRecord = await this.billingModel
      .findOne({ mrn: { $regex: `^${prefixWithHyphen}\\d+$` } })
      .collation({ locale: 'en_US', numericOrdering: true })
      .sort({ mrn: -1 })
      .select('mrn')
      .lean()
      .exec();

    let nextNumber = 1;
    if (lastRecord && lastRecord.mrn) {
      const match = lastRecord.mrn.match(
        new RegExp(`^${prefixWithHyphen}(\\d+)$`),
      );
      if (match && match[1]) {
        nextNumber = parseInt(match[1], 10) + 1;
      }
    }

    let mrn: string;
    let exists = true;
    do {
      mrn = `${prefixWithHyphen}${nextNumber.toString().padStart(5, '0')}`;
      const existing = await this.billingModel.exists({ mrn });
      exists = !!existing;
      if (exists) nextNumber++;
    } while (exists);

    return mrn;
  }

  async generateBill(createBill: CreateBillingDto) {
    createBill.doctor = this.normalizeDoctorValue(createBill.doctor);

    if (
      !createBill.salesMRN &&
      (createBill.transactionType === 'Refund' ||
        createBill.transactionType === 'Return')
    ) {
      createBill.salesMRN = String(createBill.note || '').match(
        /\bInvoice\s+([A-Z0-9-]+)/i,
      )?.[1];
    }

    const sourceBill = createBill.salesMRN
      ? await this.billingModel.findOne({ mrn: createBill.salesMRN }).lean()
      : null;
    if (sourceBill) {
      const sourceSession = await this.billingModel.db
        .collection('treatments')
        .findOne({ bill: sourceBill._id, isDeleted: { $ne: true } });
      const inheritedTherapist = String(
        sourceBill.therapistName || sourceSession?.therapistName || '',
      ).trim();
      createBill.billingCategory =
        sourceBill.billingCategory ||
        (inheritedTherapist ? 'Procedure' : createBill.billingCategory);
      createBill.therapistName = inheritedTherapist;
    }

    if (!createBill.billingCategory) {
      const isSessionBill =
        /^\s*(therapy|procedure)\s+session\s+#\s*\d+\s*$/i.test(
          String(createBill.note || ''),
        );
      if (createBill.therapistName || isSessionBill) {
        createBill.billingCategory = 'Procedure';
      } else {
        const sourceModule = await this.determineSourceModule(createBill.user);
        createBill.billingCategory =
          sourceModule === SourceModule.Reception
            ? 'Reception'
            : sourceModule === SourceModule.Lab
              ? 'Other'
              : 'Pharmacy';
      }
    }

    const prefix = await this.usersService.getPharmacyBillingPrefix(
      createBill.user,
    );
    createBill.mrn = await this.generateUniqueMRN(prefix);

    const itemsTotal = (createBill.items ?? []).reduce(
      (sum, item) =>
        sum + (item.total ?? (item.quantity ?? 1) * (item.unitPrice ?? 0)),
      0,
    );
    const totalPaid =
      (createBill.cash ?? 0) +
      (createBill.card ?? 0) +
      (createBill.upi ?? 0) +
      (createBill.discount ?? 0);

    if (!createBill.status) {
      createBill.status = totalPaid >= itemsTotal ? 'Completed' : 'Draft';
    }

    const data = await this.billingModel.create(createBill);
    if (createBill.rxId) {
      const order: any = await this.orderModel
        .findOne({ mrn: createBill.rxId })
        .populate('items.name');
      if (order) {
        order.billNo = data.mrn;
        order.cash = createBill.cash ?? 0;
        order.card = createBill.card ?? 0;
        order.upi = createBill.upi ?? 0;
        if (createBill.discount !== undefined) {
          order.discount = createBill.discount ?? 0;
        }
        const paidAmount =
          (createBill.cash ?? 0) +
          (createBill.card ?? 0) +
          (createBill.upi ?? 0) +
          (createBill.discount ?? 0);
        const getOrderItemPrice = (it: any) =>
          resolveSaleLine({
            name: it.name,
            quantity: it.quantity,
            unitPrice: it.unitPrice,
            gst: it.gst,
            batchNumber: it.batchNumber,
            expiryDate: it.expiryDate,
            item: it.name,
          }).unitPrice;
        const orderTotal = order.items.reduce(
          (total: number, it: any) => total + (it.quantity || 1) * getOrderItemPrice(it),
          0,
        );
        order.paidAmount = paidAmount >= orderTotal ? orderTotal : paidAmount;
        if (paidAmount === 0) {
          order.paymentStatus = PaymentStatus.Pending;
        } else if (paidAmount < orderTotal) {
          order.paymentStatus = PaymentStatus.Partial;
        } else {
          order.paymentStatus = PaymentStatus.Paid;
        }
        const accountant = String(order.pharmacist || '').trim();
        if (accountant && accountant !== '-') {
          data.inCharge = accountant;
          await data.save();
        }
        await order.save();
      }
    }

    // Auto-record transaction in Accounts
    try {
      const sourceModule = await this.determineSourceModule(createBill.user);
      const isRefund =
        createBill.transactionType === 'Refund' ||
        (createBill.items &&
          createBill.items.some((i: any) =>
            String(i.name || '')
              .toLowerCase()
              .includes('refund'),
          ));
      const isReturn = createBill.transactionType === 'Return';
      const ncfPayment = isSeparateNcfPayment(createBill);
      const isExpense = ncfPayment || isRefund || isReturn;

      const type = isExpense ? TransactionType.Expense : TransactionType.Income;

      const isTherapy =
        String(createBill.note || '')
          .toLowerCase()
          .includes('therapy') ||
        (createBill.items &&
          createBill.items.some((i: any) =>
            String(i.name || '')
              .toLowerCase()
              .includes('therapy'),
          ));

      const isProcedure =
        String(createBill.note || '')
          .toLowerCase()
          .includes('procedure') ||
        (createBill.items &&
          createBill.items.some((i: any) =>
            String(i.name || '')
              .toLowerCase()
              .includes('procedure'),
          ));

      // Therapy/procedure refunds route to the Therapy ledger. NCF is the
      // separate refund bill from "Mark as NCF", not the consultation sale.
      const isTherapyOrProcedure =
        isTherapy ||
        isProcedure ||
        this.isTherapyOrProcedureBill(createBill);

      let category: string;
      if (ncfPayment) {
        category = ExpenseCategory.Refund;
      } else if (isRefund) {
        category = isTherapyOrProcedure
          ? ExpenseCategory.TherapyRefund
          : ExpenseCategory.Refund;
      } else if (isReturn) {
        category = ExpenseCategory.SalesReturn;
      } else if (isTherapy) {
        category = IncomeCategory.TherapyIncome;
      } else if (isProcedure) {
        category = IncomeCategory.ProcedureIncome;
      } else if (sourceModule === SourceModule.Doctor) {
        category = IncomeCategory.ConsultationFee;
      } else if (sourceModule === SourceModule.Lab) {
        category = IncomeCategory.LaboratoryIncome;
      } else if (sourceModule === SourceModule.Reception) {
        category = IncomeCategory.ConsultationFee;
      } else {
        category = IncomeCategory.MedicineSale;
      }

      let paymentMethod = PaymentMethod.Cash;
      if (
        (createBill.card ?? 0) > (createBill.cash ?? 0) &&
        (createBill.card ?? 0) > (createBill.upi ?? 0)
      ) {
        paymentMethod = PaymentMethod.Card;
      } else if (
        (createBill.upi ?? 0) > (createBill.cash ?? 0) &&
        (createBill.upi ?? 0) > (createBill.card ?? 0)
      ) {
        paymentMethod = PaymentMethod.UPI;
      }

      const billAmount = isExpense
        ? itemsTotal > 0
          ? itemsTotal
          : totalPaid > 0
            ? totalPaid
            : Math.abs(
                (createBill.cash ?? 0) +
                  (createBill.card ?? 0) +
                  (createBill.upi ?? 0),
              )
        : totalPaid;

      // Record Expense for Refunds/Returns or Income if totalPaid > 0
      if (billAmount > 0) {
        await this.accountsService.recordTransaction({
          type,
          category,
          amount: billAmount,
          description: `${sourceModule} ${ncfPayment ? 'NCF' : isRefund ? 'Refund' : isReturn ? 'Return' : 'Bill'} #${data.mrn}`,
          billingId: String(data._id),
          paymentMethod,
          sourceModule,
          ...(ncfPayment
            ? { ledgerGroup: TallyLedgerGroup.Reception, notes: 'NCF' }
            : {}),
          costCentre: therapyCostCentre(createBill.therapistName, category),
          createdBy: createBill.user,
          transactionDate: new Date(),
        });
      }
    } catch (err) {
      console.error('Error auto recording account transaction from bill:', err);
    }

    return data;
  }

  private treatmentBillClauses() {
    return [
      { billingCategory: 'Procedure' },
      { note: /^\s*(therapy|procedure)\s+session\s+#\s*\d+\s*$/i },
      { therapistName: { $exists: true, $nin: ['', '-'] } },
      {
        transactionType: 'Refund',
        note: /\b(therapy|procedure)\s+package\s+refund\s+for\s+invoice\b/i,
      },
    ];
  }

  /**
   * Consultation, registration, NCF, and empty bills.
   * Refund/Return is not included on its own: a medicine return stays a pharmacy sale.
   */
  private receptionFeeClauses() {
    return [
      { note: /consultation|reception|registration|ncf|refund/i },
      {
        'items.name':
          /consultation|registration|ncf|refund|fee|opd|doctor|token/i,
      },
      {
        $expr: {
          $eq: [{ $size: { $ifNull: ['$items', []] } }, 0],
        },
      },
    ];
  }

  private isTherapyOrProcedureBill(bill: {
    billingCategory?: string;
    therapistName?: string;
    note?: string;
  }): boolean {
    return (
      bill.billingCategory === 'Procedure' ||
      !!String(bill.therapistName || '').trim() ||
      /^\s*(therapy|procedure)\s+session\s+#\s*\d+\s*$/i.test(
        String(bill.note || ''),
      )
    );
  }

  async getBills(
    user: mongoose.Types.ObjectId | null,
    getBillisDto: GetBillisDto,
    includeTallySync = false,
  ) {
    const {
      page = 1,
      limit = 10,
      q,
      qEnd,
      method,
      status,
      startDate,
      endDate,
      date,
      activeDate,
      userRole,
      billType,
      patientVisitor,
      sort,
    } = getBillisDto;
    const skip = (page - 1) * limit;

    const pipeline: any[] = [];

    // Lookup patient first to allow matching on patient fields
    pipeline.push({
      $lookup: {
        from: 'patients',
        localField: 'patient',
        foreignField: '_id',
        as: 'patient',
      },
    });
    pipeline.push({
      $unwind: { path: '$patient', preserveNullAndEmptyArrays: true },
    });

    const match: any = {};
    const qEndFound = qEnd
      ? await this.billingModel.exists({ mrn: qEnd.toUpperCase() })
      : false;

    if (q && qEnd && qEndFound) {
      match.mrn = { $gte: q.toUpperCase(), $lte: qEnd.toUpperCase() };
    } else if (q && q.trim()) {
      const searchRegex = new RegExp(q.trim(), 'i');
      match.$or = [
        { mrn: searchRegex },
        { 'patient.name': searchRegex },
        { 'patient.mrn': searchRegex },
        { 'patient.phoneNumber': searchRegex },
      ];
    }

    if (date) {
      const dayStart = new Date(date);
      dayStart.setHours(0, 0, 0, 0);
      const dayEnd = new Date(date);
      dayEnd.setHours(23, 59, 59, 999);
      match.createdAt = { $gte: dayStart, $lte: dayEnd };
    } else if (startDate || endDate) {
      const dateFilter: any = {};
      if (startDate) dateFilter.$gte = new Date(startDate);
      if (endDate) dateFilter.$lte = new Date(endDate);
      match.createdAt = dateFilter;
    }

    if (method) {
      if (method === 'Cash') {
        match.cash = { $ne: 0 };
      } else if (method === 'UPI') {
        match.upi = { $ne: 0 };
      } else if (method === 'Card') {
        match.card = { $ne: 0 };
      }
    }

    if (billType && billType !== 'all') {
      const receptionRegex =
        /consultation|registration|ncf|refund|fee|opd|doctor|token|reception/i;

      if (billType === 'therapy' || billType === 'procedure' || billType === 'treatment') {
        const clauses = this.treatmentBillClauses();
        if (match.$or) {
          match.$and = [...(match.$and || []), { $or: clauses }];
        } else {
          match.$or = clauses;
        }
      } else if (billType === 'pharmacy') {
        // Pharmacy category is independent of editable product names.
        match.$nor = [
          ...(match.$nor || []),
          ...this.treatmentBillClauses(),
          { billingCategory: 'Reception' },
          ...this.receptionFeeClauses(),
        ];
      } else if (billType === 'counter') {
        // Pharmacy desk: pharmacy sales plus procedure/therapy, with reception omitted.
        match.$and = [
          ...(match.$and || []),
          {
            $or: [
              ...this.treatmentBillClauses(),
              { $nor: this.receptionFeeClauses() },
            ],
          },
        ];
      } else if (billType === 'reception') {
        match.$or = [
          { transactionType: { $in: ['Refund', 'Return'] } },
          { note: receptionRegex },
          { 'items.name': receptionRegex },
        ];
      } else if (billType === 'other') {
        match.$nor = [
          ...this.treatmentBillClauses(),
          { note: receptionRegex },
          { 'items.name': receptionRegex },
          { transactionType: { $in: ['Refund', 'Return'] } },
        ];
      }
    }

    pipeline.push({ $match: match });

    // Classify first-time vs repeat: New = no earlier Sale bill for this patient
    if (patientVisitor === 'new' || patientVisitor === 'existing') {
      pipeline.push({
        $lookup: {
          from: 'billings',
          let: {
            pid: '$patient._id',
            billDate: '$createdAt',
            billId: '$_id',
          },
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
      });
      pipeline.push({
        $addFields: {
          priorSaleCount: { $size: '$priorSales' },
        },
      });
      if (patientVisitor === 'new') {
        pipeline.push({ $match: { priorSaleCount: 0 } });
      } else {
        pipeline.push({ $match: { priorSaleCount: { $gt: 0 } } });
      }
      pipeline.push({ $project: { priorSales: 0, priorSaleCount: 0 } });
    }

    pipeline.push({
      $lookup: {
        from: 'users',
        localField: 'user',
        foreignField: '_id',
        as: 'creator',
      },
    });
    pipeline.push({
      $unwind: { path: '$creator', preserveNullAndEmptyArrays: true },
    });

    const requester = user ? await this.usersService.getUserById(user) : null;
    const requesterRole = String(requester?.role || '').toLowerCase();
    const pharmacyListing =
      /^pharmacy$/i.test(userRole || '') || requesterRole.includes('pharmacy');

    if (userRole && /^reception$/i.test(userRole)) {
      pipeline.push({
        $match: {
          'creator.role': new RegExp(`^${userRole}$`, 'i'),
          $nor: this.treatmentBillClauses(),
        },
      });
    } else if (pharmacyListing) {
      const pharmacyScope: Record<string, unknown>[] = [];
      if (user) {
        pharmacyScope.unshift({ user: new mongoose.Types.ObjectId(user) });
      }
      if (userRole && /^pharmacy$/i.test(userRole)) {
        pharmacyScope.unshift({ 'creator.role': /^pharmacy$/i });
      }
      pipeline.push({ $match: { $or: pharmacyScope } });
    } else if (userRole) {
      pipeline.push({
        $match: { 'creator.role': new RegExp(`^${userRole}$`, 'i') },
      });
    } else if (user) {
      pipeline.push({
        $match: { user: new mongoose.Types.ObjectId(user) },
      });
    }

    // Add calculations for status filtering
    pipeline.push({
      $addFields: {
        itemsTotal: { $sum: '$items.total' },
        totalPaid: {
          $add: [
            { $ifNull: ['$cash', 0] },
            { $ifNull: ['$card', 0] },
            { $ifNull: ['$upi', 0] },
            { $ifNull: ['$discount', 0] },
          ],
        },
      },
    });

    if (status) {
      if (status === 'Unpaid') {
        pipeline.push({ $match: { totalPaid: 0, transactionType: 'Sale' } });
      } else if (status === 'Paid') {
        pipeline.push({
          $match: {
            transactionType: 'Sale',
            $expr: {
              $lte: [
                '$itemsTotal',
                {
                  $add: ['$totalPaid', { $cond: ['$roundOff', 1, 0] }],
                },
              ],
            },
          },
        });
      } else if (status === 'Partial') {
        pipeline.push({
          $match: {
            transactionType: 'Sale',
            $and: [
              {
                $expr: {
                  $gt: [
                    '$itemsTotal',
                    {
                      $add: ['$totalPaid', { $cond: ['$roundOff', 1, 0] }],
                    },
                  ],
                },
              },
              { totalPaid: { $gt: 0 } },
            ],
          },
        });
      }
    }

    pipeline.push({
      $facet: {
        metadata: [{ $count: 'total' }],
        data: [
          {
            $sort:
              sort === 'asc'
                ? { createdAt: 1, mrn: 1 }
                : { createdAt: -1, mrn: -1 },
          },
          ...(activeDate === 'Today' || activeDate === 'Custom' || true
            ? []
            : [{ $skip: skip }, { $limit: limit }]),
          {
            $lookup: {
              from: 'users',
              localField: 'patient.doctor',
              foreignField: '_id',
              as: 'patient.doctor',
            },
          },
          {
            $unwind: {
              path: '$patient.doctor',
              preserveNullAndEmptyArrays: true,
            },
          },
        ],
      },
    });

    const result = await this.billingModel.aggregate(pipeline).exec();

    const data = result[0].data;
    const total = result[0].metadata[0]?.total ?? 0;

    // Populate doctor names for the bills
    for (const bill of data) {
      const normalizedDoctor = this.normalizeDoctorValue(bill.doctor);
      if (normalizedDoctor) {
        const doc = await this.usersService.getUserById(normalizedDoctor);
        if (doc) {
          bill.doctor = doc;
        }
      }

      if (!normalizedDoctor) {
        bill.doctor = null;
      }
    }

    await this.attachSessionTherapists(data);
    await this.enrichBillingCategories(data);
    await this.repairZeroPricedBills(data);

    if (includeTallySync) {
      const statuses = await this.accountsService.billTallySyncStatuses(data);
      for (const bill of data) {
        bill.tallySynced = statuses.get(String(bill._id)) ?? false;
      }
    }

    return { data, total };
  }

  /**
   * One aggregation for the accountant category CSVs. Date, payment method,
   * search, and patient type are applied in the pipeline. Doctor, status,
   * therapist, and category are applied while the cursor is written out, so
   * the browser never receives the bill list.
   */
  async writeAccountantCategoryCsv(
    query: ExportAccountantBillingDto,
    res: Response,
  ) {
    const pipeline = buildAccountantExportPipeline(query);
    const cursor = this.billingModel
      .aggregate(pipeline as unknown as mongoose.PipelineStage[])
      .allowDiskUse(true)
      .cursor({ batchSize: 300 });
    const house = configuration();
    const infer = (user: ExportUser) =>
      categoryFromCreator(user, {
        labId: house.in_house_lab_id,
        pharmacyId: house.in_house_pharmacy_id,
        receptionId: house.in_house_reception_id,
      });

    const writeLine = (line: string) =>
      new Promise<void>((resolve, reject) => {
        const ok = res.write(`${line}\n`);
        if (ok) {
          resolve();
          return;
        }
        res.once('drain', () => resolve());
        res.once('error', reject);
      });

    try {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${accountantExportFilename(query.category)}"`,
      );
      res.status(200);
      await writeLine(`\uFEFF${accountantCsvHeaderLine(query.category)}`);
      let index = 0;
      for await (const doc of cursor) {
        const row = selectExportRow(doc as AggregateExportBill, query, infer);
        if (!row) continue;
        index += 1;
        await writeLine(accountantCsvRecord(query.category, row, index));
      }
      res.end();
    } finally {
      await cursor.close();
    }
  }

  /**
   * Therapy and procedure bills keep the therapist and the prescribing doctor
   * from the visit. The bill itself often has no doctor id, because the visit
   * stored the doctor's name and that name was not an id.
   */
  private async attachSessionTherapists(bills: any[]) {
    if (!bills?.length) return;

    const ids = bills.map((bill) => bill._id).filter(Boolean);
    let sessions: {
      bill?: unknown;
      therapistName?: string;
      doctor?: unknown;
      doctorName?: unknown;
    }[] = [];
    try {
      sessions = await this.billingModel.db
        .collection('treatments')
        .find({ bill: { $in: ids }, isDeleted: { $ne: true } })
        .project({ bill: 1, therapistName: 1, doctor: 1, doctorName: 1 })
        .toArray();
    } catch {
      sessions = [];
    }

    const therapists = new Map<string, string>();
    const visits = new Map<string, { id: string | null; name: string }>();
    for (const session of sessions) {
      if (!session.bill) continue;
      const key = String(session.bill);
      const therapist = String(session.therapistName || '').trim();
      if (therapist && therapist !== '-') therapists.set(key, therapist);
      const picked = pickVisitDoctor(session);
      const current = visits.get(key);
      visits.set(key, {
        id: picked.id || current?.id || null,
        name: picked.name || current?.name || '',
      });
    }

    for (const bill of bills) {
      const key = String(bill._id);
      const stored = String(bill.therapistName || '').trim();
      const linked = therapists.get(key) || '';
      const name = stored && stored !== '-' ? stored : linked;
      bill.therapistName = name && name !== '-' ? name : '';

      if (displayDoctorName(bill.doctor)) continue;
      const visit = visits.get(key);
      if (!visit || (!visit.id && !visit.name)) continue;

      if (visit.id) {
        try {
          const doc = await this.usersService.getUserById(visit.id);
          if (doc && displayDoctorName(doc)) {
            bill.doctor = doc;
            await this.storeVisitDoctor(bill._id, doc._id || visit.id);
            continue;
          }
        } catch (error) {
          console.error('Failed to look up visit doctor:', error);
        }
      }
      if (visit.name) {
        bill.doctor = { name: visit.name };
      }
    }
  }

  /** Resolve old refund records through their original invoice instead of their line text. */
  private async enrichBillingCategories(bills: any[]) {
    if (!bills?.length) return;

    const refundSourceMrns = new Map<string, string>();
    for (const bill of bills) {
      if (!['Refund', 'Return'].includes(bill.transactionType)) continue;
      const sourceMrn =
        String(bill.salesMRN || '').trim() ||
        String(bill.note || '').match(/\bInvoice\s+([A-Z0-9-]+)/i)?.[1] ||
        '';
      if (sourceMrn) refundSourceMrns.set(String(bill._id), sourceMrn);
    }

    const sourceMrns = [...new Set(refundSourceMrns.values())];
    const sourceBills = sourceMrns.length
      ? await this.billingModel.find({ mrn: { $in: sourceMrns } }).lean()
      : [];
    await this.attachSessionTherapists(sourceBills);

    const sourceByMrn = new Map<string, any>();
    for (const source of sourceBills) {
      if (!source.billingCategory) {
        if (this.isTherapyOrProcedureBill(source)) {
          source.billingCategory = 'Procedure';
        } else {
          const module = await this.determineSourceModule(source.user);
          source.billingCategory =
            module === SourceModule.Reception
              ? 'Reception'
              : module === SourceModule.Lab
                ? 'Other'
                : 'Pharmacy';
        }
      }
      sourceByMrn.set(source.mrn, source);
    }

    for (const bill of bills) {
      if (!bill.billingCategory) {
        const sourceMrn = refundSourceMrns.get(String(bill._id));
        const source = sourceMrn ? sourceByMrn.get(sourceMrn) : null;
        if (source) {
          bill.salesMRN = source.mrn;
          bill.billingCategory = source.billingCategory;
          bill.therapistName = source.therapistName || '';
        } else if (this.isTherapyOrProcedureBill(bill)) {
          bill.billingCategory = 'Procedure';
        } else {
          const module = await this.determineSourceModule(bill.user);
          bill.billingCategory =
            module === SourceModule.Reception
              ? 'Reception'
              : module === SourceModule.Lab
                ? 'Other'
                : 'Pharmacy';
        }
      }
    }
  }

  /** Keep a resolved visit doctor on the bill when the bill had none. */
  private async storeVisitDoctor(billId: unknown, doctorId: unknown) {
    if (!billId || !doctorId || typeof this.billingModel.updateOne !== 'function') {
      return;
    }
    try {
      await this.billingModel.updateOne(
        {
          _id: billId,
          $or: [{ doctor: null }, { doctor: { $exists: false } }],
        },
        { $set: { doctor: doctorId } },
      );
    } catch (error) {
      console.error('Failed to store visit doctor on bill:', error);
    }
  }

  /**
   * Bills created before the batch price was copied onto the line were stored
   * at ₹0. Fill unit price, GST, batch, and expiry from the linked order.
   */
  private async repairZeroPricedBills(bills: any[]) {
    const candidates = (bills || []).filter(
      (bill) =>
        Array.isArray(bill?.items) &&
        bill.items.length > 0 &&
        bill.items.every(
          (item) =>
            !(Number(item?.unitPrice) > 0) && !(Number(item?.total) > 0),
        ),
    );
    if (!candidates.length) return;

    const mrns = candidates.map((bill) => bill.mrn).filter(Boolean);
    if (!mrns.length) return;

    const orders = await this.orderModel
      .find({ billNo: { $in: mrns } })
      .populate('items.name')
      .lean();
    const byBill = new Map(orders.map((order: any) => [order.billNo, order]));

    for (const bill of candidates) {
      const order = byBill.get(bill.mrn);
      if (!order) continue;

      let changed = false;
      const items = bill.items.map((line: any, index: number) => {
        const orderItem =
          (order.items || []).find((it: any) => {
            const itemName =
              it?.name && typeof it.name === 'object' ? it.name.name : '';
            return (
              itemName &&
              itemName.toLowerCase() === String(line?.name || '').toLowerCase()
            );
          }) || order.items?.[index];
        if (!orderItem) return line;

        const itemDoc =
          orderItem.name && typeof orderItem.name === 'object'
            ? orderItem.name
            : undefined;
        const resolved = resolveSaleLine({
          name: line.name || itemDoc?.name,
          quantity: line.quantity || orderItem.quantity,
          unitPrice: line.unitPrice || orderItem.unitPrice,
          gst: line.gst || orderItem.gst,
          batchNumber: line.batchNumber || orderItem.batchNumber,
          expiryDate: line.expiryDate || orderItem.expiryDate,
          item: itemDoc,
        });
        if (!(resolved.unitPrice > 0)) return line;
        changed = true;
        return {
          ...line,
          name: line.name || resolved.name,
          quantity: resolved.quantity,
          unitPrice: resolved.unitPrice,
          gst: resolved.gst || Number(line.gst) || 0,
          total: resolved.total,
          batchNumber: resolved.batchNumber,
          expiryDate: resolved.expiryDate,
          generic: line.generic || resolved.generic,
        };
      });

      if (!changed) continue;
      bill.items = items;
      if (bill._id) {
        await this.billingModel.updateOne(
          { _id: bill._id },
          { $set: { items } },
        );
      }
    }
  }

  async getBill(id: mongoose.Types.ObjectId) {
    if (!mongoose.isValidObjectId(id))
      throw new BadRequestException('Please provide a valid bill id');
    const data = await this.billingModel
      .findById(id)
      .populate('patient')
      .populate('items')
      .lean()
      .exec();
    if (!data) throw new NotFoundException('Bill is not found.');

    const normalizedDoctor = this.normalizeDoctorValue(data.doctor);
    if (normalizedDoctor) {
      const doc = await this.usersService.getUserById(normalizedDoctor);
      if (doc) {
        (data as any).doctor = doc;
      }
    }
    if (!normalizedDoctor) {
      (data as any).doctor = null;
    }
    await this.repairZeroPricedBills([data]);
    return data;
  }

  async getBillByReportId(reportId: mongoose.Types.ObjectId) {
    if (!mongoose.isValidObjectId(reportId))
      throw new BadRequestException('Please provide a valid report id');
    const data = await this.billingModel
      .findOne({ reportId })
      .populate('patient')
      .populate('items')
      .lean()
      .exec();
    if (!data) throw new NotFoundException('Bill is not found.');

    const normalizedDoctor = this.normalizeDoctorValue(data.doctor);
    if (normalizedDoctor) {
      const doc = await this.usersService.getUserById(normalizedDoctor);
      if (doc) {
        (data as any).doctor = doc;
      }
    }
    if (!normalizedDoctor) {
      (data as any).doctor = null;
    }
    return data;
  }

  async updateBill(
    id: mongoose.Types.ObjectId,
    updateBillDto: UpdateBillingDto,
  ) {
    if (!mongoose.isValidObjectId(id))
      throw new BadRequestException('Please provide a valid bill id');

    const existingBill = await this.billingModel.findById(id);
    if (!existingBill) throw new NotFoundException('Bill is not found.');

    if (existingBill.status === 'Completed') {
      throw new BadRequestException('Cannot edit a completed bill');
    }

    const data = await this.billingModel.findByIdAndUpdate(
      id,
      { $set: updateBillDto },
      { new: true },
    );
    return data;
  }

  async updateBillStatusByReportId(
    reportId: mongoose.Types.ObjectId,
    status: 'Draft' | 'Completed',
  ) {
    if (!mongoose.isValidObjectId(reportId))
      throw new BadRequestException('Please provide a valid report id');

    const data = await this.billingModel.findOneAndUpdate(
      { reportId },
      { $set: { status } },
      { new: true },
    );
    return data;
  }

  async addBillingItem(
    addBillingItemDto: AddBillingItemDto,
    user: mongoose.Types.ObjectId,
  ) {
    const isExist = await this.billingItemModel.exists({
      user,
      code: addBillingItemDto.code,
    });

    if (isExist) {
      throw new BadRequestException(
        'Item code already exists in billing items.',
      );
    }
    const data = await this.billingItemModel.create({
      user,
      ...addBillingItemDto,
    });
    return data;
  }

  async updateBillingItem(
    id: mongoose.Types.ObjectId,
    updateBillingItemDto: UpdateBillingItemDto,
    user: mongoose.Types.ObjectId,
  ) {
    if (!mongoose.isValidObjectId(id)) {
      throw new BadRequestException('Invalid billing item ID');
    }

    if (updateBillingItemDto.code) {
      const isExist = await this.billingItemModel.exists({
        user,
        code: updateBillingItemDto.code,
        _id: { $ne: id },
      });

      if (isExist) {
        throw new BadRequestException('Item code already exists in billing.');
      }
    }

    const data = await this.billingItemModel.findOneAndUpdate(
      { _id: id, user },
      updateBillingItemDto,
      { new: true },
    );

    if (!data) {
      throw new NotFoundException('Billing item not found');
    }

    return data;
  }

  async getBillingItems(
    { item }: GetBillingItemDto,
    user: mongoose.Types.ObjectId,
  ) {
    const filter: any = { user };

    if (item) {
      filter.$or = [
        { item: new RegExp(`^${item}`, 'i') },
        { code: new RegExp(`^${item}`, 'i') },
      ];
    }

    return this.billingItemModel.find(filter).lean().exec();
  }

  async deleteBillingItem(item: string, user: mongoose.Types.ObjectId) {
    const data = await this.billingItemModel.findOneAndDelete({ user, item });
    return data;
  }

  async addPayment(
    id: mongoose.Types.ObjectId,
    addPaymentDto: AddPaymentDto,
    user?: mongoose.Types.ObjectId,
  ) {
    const data = await this.billingModel.findOneAndUpdate(
      { _id: id },
      {
        $set: {
          cash: addPaymentDto.cash,
          upi: addPaymentDto.upi,
          card: addPaymentDto.card,
          ...(addPaymentDto.discount !== undefined
            ? { discount: addPaymentDto.discount }
            : {}),
        },
      },
      { new: true },
    );
    if (!data) throw new NotFoundException('Bill is not found.');

    const totalNewPaid =
      (addPaymentDto.cash ?? 0) +
      (addPaymentDto.card ?? 0) +
      (addPaymentDto.upi ?? 0);
    if (totalNewPaid > 0) {
      try {
        const sourceModule = await this.determineSourceModule(
          user || data.user,
        );
        const isRefund =
          data.transactionType === 'Refund' ||
          (data.items &&
            data.items.some((i: any) =>
              String(i.name || '')
                .toLowerCase()
                .includes('refund'),
            ));
        const isReturn = data.transactionType === 'Return';
        const ncfPayment = isSeparateNcfPayment(data);
        const isExpense = ncfPayment || isRefund || isReturn;

        const type = isExpense
          ? TransactionType.Expense
          : TransactionType.Income;

        const isTherapy =
          String(data.note || '')
            .toLowerCase()
            .includes('therapy') ||
          (data.items &&
            data.items.some((i: any) =>
              String(i.name || '')
                .toLowerCase()
                .includes('therapy'),
            ));

        const isProcedure =
          String(data.note || '')
            .toLowerCase()
            .includes('procedure') ||
          (data.items &&
            data.items.some((i: any) =>
              String(i.name || '')
                .toLowerCase()
                .includes('procedure'),
            ));

        const isTherapyOrProcedure =
          isTherapy || isProcedure || this.isTherapyOrProcedureBill(data);

        let category: string;
        if (ncfPayment) {
          category = ExpenseCategory.Refund;
        } else if (isRefund) {
          category = isTherapyOrProcedure
            ? ExpenseCategory.TherapyRefund
            : ExpenseCategory.Refund;
        } else if (isReturn) {
          category = ExpenseCategory.SalesReturn;
        } else if (isTherapy) {
          category = IncomeCategory.TherapyIncome;
        } else if (isProcedure) {
          category = IncomeCategory.ProcedureIncome;
        } else if (sourceModule === SourceModule.Doctor) {
          category = IncomeCategory.ConsultationFee;
        } else if (sourceModule === SourceModule.Lab) {
          category = IncomeCategory.LaboratoryIncome;
        } else if (sourceModule === SourceModule.Reception) {
          category = IncomeCategory.ConsultationFee;
        } else {
          category = IncomeCategory.MedicineSale;
        }

        let paymentMethod = PaymentMethod.Cash;
        if (
          (addPaymentDto.card ?? 0) > (addPaymentDto.cash ?? 0) &&
          (addPaymentDto.card ?? 0) > (addPaymentDto.upi ?? 0)
        ) {
          paymentMethod = PaymentMethod.Card;
        } else if (
          (addPaymentDto.upi ?? 0) > (addPaymentDto.cash ?? 0) &&
          (addPaymentDto.upi ?? 0) > (addPaymentDto.card ?? 0)
        ) {
          paymentMethod = PaymentMethod.UPI;
        }

        await this.accountsService.recordTransaction({
          type,
          category,
          amount: totalNewPaid,
          description: `${sourceModule} ${ncfPayment ? 'NCF' : isRefund ? 'Refund' : isReturn ? 'Return' : 'Payment'} for Bill #${data.mrn}`,
          billingId: String(data._id),
          paymentMethod,
          sourceModule,
          ...(ncfPayment
            ? { ledgerGroup: TallyLedgerGroup.Reception, notes: 'NCF' }
            : {}),
          costCentre: therapyCostCentre(data.therapistName, category),
          createdBy: user || data.user,
          transactionDate: new Date(),
        });
      } catch (err) {
        console.error(
          'Error recording account transaction in addPayment:',
          err,
        );
      }
    }

    return data;
  }

  async markAsPaid(id: mongoose.Types.ObjectId, markAsPaidDto: MarkAsPaidDto) {
    const existingBill = await this.billingModel.findById(id);
    if (!existingBill) throw new NotFoundException('Bill is not found.');

    const inputCash = Math.max(0, Number(markAsPaidDto.cash) || 0);
    const inputCard = Math.max(0, Number(markAsPaidDto.card) || 0);
    const inputUpi = Math.max(0, Number(markAsPaidDto.upi) || 0);
    const inputDiscount = Math.max(0, Number(markAsPaidDto.discount) || 0);
    const replace = markAsPaidDto.replace === true;

    const currentCash = existingBill.cash || 0;
    const currentCard = existingBill.card || 0;
    const currentUpi = existingBill.upi || 0;
    const currentDiscount = existingBill.discount || 0;

    // In replace mode the input is the final split; otherwise it is added on top.
    const newCash = replace ? inputCash : currentCash + inputCash;
    const newCard = replace ? inputCard : currentCard + inputCard;
    const newUpi = replace ? inputUpi : currentUpi + inputUpi;
    const newDiscount = replace ? inputDiscount : currentDiscount + inputDiscount;

    const deltaCash = newCash - currentCash;
    const deltaCard = newCard - currentCard;
    const deltaUpi = newUpi - currentUpi;

    const totalPaid = newCash + newCard + newUpi + newDiscount;
    const itemsTotal = (existingBill.items || []).reduce(
      (a, b) => a + (b.total ?? 0),
      0,
    );
    const roundOffAmount = existingBill.roundOff ? itemsTotal % 1 : 0;
    const netTotal = itemsTotal - roundOffAmount;

    if (totalPaid > netTotal + 0.01) {
      throw new BadRequestException(
        'Payment split cannot exceed the bill total.',
      );
    }

    const updateObj: any = replace
      ? {
          $set: {
            cash: newCash,
            card: newCard,
            upi: newUpi,
            discount: newDiscount,
          },
        }
      : {
          $inc: {
            cash: inputCash,
            card: inputCard,
            upi: inputUpi,
            discount: inputDiscount,
          },
        };

    if (totalPaid >= netTotal - 0.01) {
      updateObj.$set = { ...(updateObj.$set || {}), status: 'Completed' };
    }

    const data = await this.billingModel.findOneAndUpdate(
      { _id: id },
      updateObj,
      { new: true },
    );
    if (!data) throw new NotFoundException('Bill is not found.');

    const hasMethodChange =
      Math.abs(deltaCash) > 0.001 ||
      Math.abs(deltaCard) > 0.001 ||
      Math.abs(deltaUpi) > 0.001;
    if (hasMethodChange) {
      try {
        const sourceModule = await this.determineSourceModule(data.user);
        const isRefund =
          data.transactionType === 'Refund' ||
          (data.items &&
            data.items.some((i: any) =>
              String(i.name || '')
                .toLowerCase()
                .includes('refund'),
            ));
        const isReturn = data.transactionType === 'Return';
        const ncfPayment = isSeparateNcfPayment(data);
        const isExpense = ncfPayment || isRefund || isReturn;

        const type = isExpense
          ? TransactionType.Expense
          : TransactionType.Income;

        const isTherapy =
          String(data.note || '')
            .toLowerCase()
            .includes('therapy') ||
          (data.items &&
            data.items.some((i: any) =>
              String(i.name || '')
                .toLowerCase()
                .includes('therapy'),
            ));

        const isProcedure =
          String(data.note || '')
            .toLowerCase()
            .includes('procedure') ||
          (data.items &&
            data.items.some((i: any) =>
              String(i.name || '')
                .toLowerCase()
                .includes('procedure'),
            ));

        const isTherapyOrProcedure =
          isTherapy || isProcedure || this.isTherapyOrProcedureBill(data);

        let category: string;
        if (ncfPayment) {
          category = ExpenseCategory.Refund;
        } else if (isRefund) {
          category = isTherapyOrProcedure
            ? ExpenseCategory.TherapyRefund
            : ExpenseCategory.Refund;
        } else if (isReturn) {
          category = ExpenseCategory.SalesReturn;
        } else if (isTherapy) {
          category = IncomeCategory.TherapyIncome;
        } else if (isProcedure) {
          category = IncomeCategory.ProcedureIncome;
        } else if (sourceModule === SourceModule.Doctor) {
          category = IncomeCategory.ConsultationFee;
        } else if (sourceModule === SourceModule.Lab) {
          category = IncomeCategory.LaboratoryIncome;
        } else if (sourceModule === SourceModule.Reception) {
          category = IncomeCategory.ConsultationFee;
        } else {
          category = IncomeCategory.MedicineSale;
        }

        // Payment-method corrections stay on the same ledger as the bill
        // they correct (PaymentCorrection itself does not identify a ledger).
        const ledgerGroup = ledgerGroupForCategory(category);

        const reverseType = isExpense
          ? TransactionType.Income
          : TransactionType.Expense;
        const correctionCategory = isExpense
          ? IncomeCategory.PaymentCorrection
          : ExpenseCategory.PaymentCorrection;
        const reverseCorrectionCategory = isExpense
          ? ExpenseCategory.PaymentCorrection
          : IncomeCategory.PaymentCorrection;
        const paymentLabel = ncfPayment
          ? 'NCF'
          : isRefund
            ? 'Refund'
            : isReturn
              ? 'Return'
              : 'Payment';

        const deltas: { amount: number; method: PaymentMethod }[] = [
          { amount: deltaCash, method: PaymentMethod.Cash },
          { amount: deltaCard, method: PaymentMethod.Card },
          { amount: deltaUpi, method: PaymentMethod.UPI },
        ];

        // Amount moved off one method must be re-posted to another as a
        // correction so the bill's income category is not inflated.
        let swapToReassign = 0;
        for (const d of deltas) {
          if (d.amount < -0.001) {
            const amount = Math.abs(d.amount);
            swapToReassign += amount;
            await this.accountsService.recordTransaction({
              type: reverseType,
              category: correctionCategory,
              amount,
              description: `${sourceModule} payment method correction for Bill #${data.mrn} (${d.method} reduced)`,
              billingId: String(data._id),
              paymentMethod: d.method,
              sourceModule,
              ledgerGroup,
              costCentre: therapyCostCentre(
                data.therapistName,
                category,
                ledgerGroup,
              ),
              createdBy: data.user,
              transactionDate: new Date(),
            });
          }
        }

        for (const d of deltas) {
          if (d.amount <= 0.001) continue;
          const reassigned = Math.min(swapToReassign, d.amount);
          swapToReassign -= reassigned;
          const fresh = d.amount - reassigned;

          if (reassigned > 0.001) {
            await this.accountsService.recordTransaction({
              type,
              category: reverseCorrectionCategory,
              amount: reassigned,
              description: `${sourceModule} payment method correction for Bill #${data.mrn} (${d.method} increased)`,
              billingId: String(data._id),
              paymentMethod: d.method,
              sourceModule,
              ledgerGroup,
              costCentre: therapyCostCentre(
                data.therapistName,
                category,
                ledgerGroup,
              ),
              createdBy: data.user,
              transactionDate: new Date(),
            });
          }
          if (fresh > 0.001) {
            await this.accountsService.recordTransaction({
              type,
              category,
              amount: fresh,
              description: `${sourceModule} ${paymentLabel} for Bill #${data.mrn} (${d.method})`,
              billingId: String(data._id),
              paymentMethod: d.method,
              sourceModule,
              ledgerGroup,
              costCentre: therapyCostCentre(
                data.therapistName,
                category,
                ledgerGroup,
              ),
              ...(ncfPayment ? { notes: 'NCF' } : {}),
              createdBy: data.user,
              transactionDate: new Date(),
            });
          }
        }
      } catch (err) {
        console.error(
          'Error recording account transaction in markAsPaid:',
          err,
        );
      }
    }

    return data;
  }

  async getBillDropDown(getBillDropDownDto: GetBillDropdownDto) {
    const { query = '' } = getBillDropDownDto;
    const safeQuery = String(query).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

    const data = await this.billingModel
      .find({ mrn: new RegExp(safeQuery, 'i'), transactionType: 'Sale' })
      .limit(10)
      .select('user patient mrn')
      .populate('patient', 'name phoneNumber gender dateOfBirth mrn address')
      .lean()
      .exec();
    return data;
  }

  async getSingleCustomerBill(q: string, role?: string) {
    let data = await this.billingModel
      .find({ patient: q })
      .populate('patient', 'name phoneNumber gender dateOfBirth mrn address')
      .populate('user', 'name role email')
      .sort({ createdAt: -1 })
      .lean()
      .exec();

    if (role) {
      data = data.filter((bill: any) => {
        const userRole = (bill.user?.role || '').toLowerCase();
        if (role.toLowerCase() === 'pharmacy') {
          if (this.isTherapyOrProcedureBill(bill)) return true;
          if (userRole.includes('pharmacy')) return true;
          if (userRole === 'doctor' || userRole === 'lab' || userRole === 'reception') return false;
          if (bill.reportId || bill.tokenNumber || bill.token) return false;
          const noteStr = String(bill.note || '').toLowerCase();
          if (/consultation|registration|token|ncf/i.test(noteStr)) return false;
          const items = bill.items || [];
          if (items.length === 0) return false;
          return items.some((it: any) => {
            const n = String(typeof it.name === 'string' ? it.name : it.name?.name || '').toLowerCase();
            return !/consultation|registration|token|ncf|lab|blood|scan|x-ray|ecg/i.test(n);
          });
        }
        if (role.toLowerCase() === 'reception' && this.isTherapyOrProcedureBill(bill)) {
          return false;
        }
        return new RegExp(`^${role}$`, 'i').test(userRole);
      });
    }

    for (const bill of data) {
      if (bill.doctor && mongoose.isValidObjectId(bill.doctor)) {
        const doc = await this.usersService.getUserById(bill.doctor);
        if (doc) {
          (bill as any).doctor = doc;
        }
      }
    }
    await this.repairZeroPricedBills(data);
    return data;
  }

  /**
   * Public API to convert a string doctor ID to MongoDB ObjectId
   * Only converts if the string is a valid MongoDB ObjectId
   * Returns null if the string is "Self", "self", "-", empty, or not a valid ObjectId
   */
  validateAndConvertDoctorString(
    doctorString: string,
  ): { valid: boolean; objectId: string | null; message: string } {
    if (!doctorString || typeof doctorString !== 'string') {
      return {
        valid: false,
        objectId: null,
        message: 'Doctor string is required and must be a string',
      };
    }

    const trimmed = doctorString.trim();

    if (!trimmed || trimmed === 'Self' || trimmed === 'self' || trimmed === '-') {
      return {
        valid: true,
        objectId: null,
        message:
          'Doctor string represents "Self" or empty - converted to null (no specific doctor)',
      };
    }

    if (!mongoose.isValidObjectId(trimmed)) {
      return {
        valid: false,
        objectId: null,
        message: `"${trimmed}" is not a valid MongoDB ObjectId`,
      };
    }

    const objectId = new mongoose.Types.ObjectId(trimmed).toString();
    return {
      valid: true,
      objectId,
      message: `Successfully converted "${trimmed}" to ObjectId: ${objectId}`,
    };
  }

  /**
   * Pharmacy sales are created with no cash/card/UPI. Payment is written
   * onto the bill afterwards and, until this call, never became an account
   * receipt — so Tally exported pharmacy returns but not medicine sales.
   * Receipt amount is only cash + card + UPI still missing from Medicine
   * Sale rows for this invoice. Unpaid bills and returns/refunds are skipped.
   */
  async recordPharmacySaleReceipt(
    bill: {
      _id?: unknown;
      mrn?: string | null;
      billingCategory?: string | null;
      transactionType?: string | null;
      cash?: number | null;
      card?: number | null;
      upi?: number | null;
      user?: string | mongoose.Types.ObjectId | null;
      createdAt?: Date | string | null;
    },
    options?: { deferTally?: boolean },
  ) {
    try {
      const mrn = String(bill?.mrn || '').trim();
      if (!mrn) return;
      const already = await this.accountsService.sumMedicineSaleReceipts(mrn);
      const lines = pharmacySaleReceipts(bill, already);
      const parsed = bill.createdAt ? new Date(bill.createdAt) : new Date();
      const transactionDate = Number.isNaN(parsed.getTime())
        ? new Date()
        : parsed;
      for (const line of lines) {
        await this.accountsService.recordTransaction({
          type: TransactionType.Income,
          category: IncomeCategory.MedicineSale,
          amount: line.amount,
          description: `Pharmacy Bill #${mrn} (${line.method})`,
          billingId: bill._id ? String(bill._id) : undefined,
          paymentMethod: line.method as PaymentMethod,
          sourceModule: SourceModule.Pharmacy,
          ledgerGroup: TallyLedgerGroup.Pharmacy,
          createdBy: bill.user ?? undefined,
          transactionDate,
          ...(options?.deferTally ? { deferTally: true } : {}),
        });
      }
    } catch (err) {
      console.error('Error recording pharmacy sale receipt:', err);
    }
  }

  /** Paid pharmacy sales that never produced a receipt, included in the next sync. */
  async backfillPaidPharmacyReceipts() {
    const bills = await this.billingModel
      .find({
        billingCategory: 'Pharmacy',
        transactionType: { $nin: ['Refund', 'Return'] },
        $or: [{ cash: { $gt: 0 } }, { card: { $gt: 0 } }, { upi: { $gt: 0 } }],
      })
      .select(
        'mrn billingCategory transactionType cash card upi user createdAt',
      )
      .lean();
    for (const bill of bills) {
      await this.recordPharmacySaleReceipt(bill, { deferTally: true });
    }
  }
}
