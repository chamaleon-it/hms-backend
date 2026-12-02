import { Controller, Get, Query, Res, UseGuards } from '@nestjs/common';
import { AdminService } from './admin.service';
import { JwtAuthGuard } from '../auth/auth.guard';
import { RolesGuard } from '../auth/roles.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { UserRole } from '../users/schemas/user.schema';
import { BillingService } from '../billing/billing.service';
import { GetBillisDto } from '../billing/dto/get-bills.dto';
import { ExportAccountantBillingDto } from '../billing/dto/export-accountant-billing.dto';
import type { Response } from 'express';

@Controller('admin')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.ADMIN)
export class AdminController {
  constructor(
    private readonly adminService: AdminService,
    private readonly billingService: BillingService,
  ) {}

  @Get('billing')
  @Roles(UserRole.ADMIN, UserRole.ACCOUNTANT)
  async getAllBills(@Query() getBillisDto: GetBillisDto) {
    const { data, total } = await this.billingService.getBills(
      null,
      getBillisDto,
      true,
    );
    return {
      message: 'All bills retrieved successfully.',
      data,
      total,
      page: Number(getBillisDto.page),
      limit: Number(getBillisDto.limit),
    };
  }

  @Get('billing/export-csv')
  @Roles(UserRole.ADMIN, UserRole.ACCOUNTANT)
  async exportBillingCsv(
    @Query() query: ExportAccountantBillingDto,
    @Res() res: Response,
  ) {
    try {
      await this.billingService.writeAccountantCategoryCsv(query, res);
    } catch (error) {
      if (res.headersSent) {
        res.end();
        return;
      }
      throw error;
    }
  }

  @Get('dashboard/stats')
  @Roles(UserRole.ADMIN, UserRole.ACCOUNTANT)
  async getDashboardStats() {
    const data = await this.adminService.getDashboardStats();
    return { message: 'Dashboard stats retrieved', data };
  }

  @Get('dashboard/analytics')
  @Roles(UserRole.ADMIN, UserRole.ACCOUNTANT)
  async getDashboardAnalytics(@Query('range') range: string) {
    const data = await this.adminService.getDashboardAnalytics(range);
    return { message: 'Dashboard analytics retrieved', data };
  }

  @Get('users')
  async getAllUsers() {
    const data = await this.adminService.getAllUsers();
    return { message: 'All users retrieved', data };
  }

  @Get('doctors')
  @Roles(UserRole.ADMIN, UserRole.ACCOUNTANT)
  async getAllDoctors() {
    const data = await this.adminService.getUsersByRole(UserRole.DOCTOR);
    return { message: 'Doctors retrieved', data };
  }

  @Get('clinical/analytics')
  async getClinicalAnalytics(
    @Query('range') range?: string,
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
  ) {
    const data = await this.adminService.getClinicalAnalytics({
      range,
      startDate,
      endDate,
    });
    return { message: 'Clinical analytics retrieved successfully', data };
  }

  @Get('patients')
  async getPatients(
    @Query('page') page?: number,
    @Query('limit') limit?: number,
    @Query('search') search?: string,
    @Query('gender') gender?: string,
    @Query('doctor') doctor?: string,
    @Query('status') status?: string,
  ) {
    const { data, total } = await this.adminService.getPatientsList({
      page,
      limit,
      search,
      gender,
      doctor,
      status,
    });
    return {
      message: 'Patients list retrieved successfully',
      data,
      total,
      page: Number(page) || 1,
      limit: Number(limit) || 10,
    };
  }

  @Get('staff')
  async getAllStaff() {
    const data = await this.adminService.getAllStaff();
    return { message: 'Staff retrieved', data };
  }
}
