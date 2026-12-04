import { BadRequestException, Body, Controller, Delete, ForbiddenException, Get, Headers, Param, Patch, Post, Query, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { BookingService } from '../booking/booking.service';
import { DriverService } from '../driver/driver.service';
import { DocumentsService } from '../documents/documents.service';
import { AuthService } from '../identity/auth.service';
import { PaymentsService } from '../payments/payments.service';
import { AuditService } from './audit.service';
import { SafetyService } from '../safety/safety.service';
import { SchedulingService } from '../scheduling/scheduling.service';
import { AccountsService } from '../accounts/accounts.service';

@ApiTags('dispatch')
@ApiBearerAuth()
@Controller('dispatch')
export class DispatchController {
  constructor(
    private readonly booking: BookingService,
    private readonly driver: DriverService,
    private readonly safety: SafetyService,
    private readonly scheduling: SchedulingService,
    private readonly auth: AuthService,
    private readonly audit: AuditService,
    private readonly documents: DocumentsService,
    private readonly payments: PaymentsService,
    private readonly config: ConfigService,
    private readonly accounts: AccountsService,
  ) {}

  @Get('overview')
  async overview(@Headers('authorization') authHeader?: string) {
    await this.requireOps(authHeader);
    const rides = this.booking.allRides();
    const incidents = this.safety.allIncidents();
    const scheduled = this.scheduling.allScheduledRides();
    const nairobiToday = nairobiDate(new Date().toISOString());
    const completedToday = rides.filter(
      (r) => r.state === 'COMPLETED' && nairobiDate(r.createdAt) === nairobiToday,
    );
    return {
      metrics: {
        activeRides: rides.filter((r) => ['SEARCHING', 'ASSIGNED', 'ARRIVING', 'ARRIVED', 'IN_PROGRESS'].includes(r.state)).length,
        completedToday: completedToday.length,
        grossToday: completedToday.reduce((sum, r) => sum + r.fare, 0),
        openIncidents: incidents.filter((i) => ['OPEN', 'ACKED'].includes(i.state)).length,
        driversOnline: this.driver.onlineDriverCount(),
        scheduledUpcoming: scheduled.filter((s) => s.status === 'SCHEDULED').length,
      },
      rides: rides.slice(0, 8),
      incidents: incidents.slice(0, 8),
    };
  }

  @Get('rides')
  async rides(@Headers('authorization') authHeader?: string) {
    await this.requireOps(authHeader);
    return { rides: this.booking.allRides() };
  }

  @Post('rides/:id/cancel')
  async cancelRide(
    @Headers('authorization') authHeader: string | undefined,
    @Param('id') id: string,
    @Body() body: { reason?: string; note?: string },
  ) {
    const actor = await this.requireOps(authHeader);
    const ride = this.booking.cancelRideByOps(id, body?.reason, body?.note);
    this.audit.record(actor, 'ride.cancel', 'ride', id, { fare: ride.fare, reason: ride.cancellation?.label, by: 'dispatch' });
    return { ride };
  }

  @Get('incidents')
  async incidents(@Headers('authorization') authHeader?: string) {
    await this.requireOps(authHeader);
    return { incidents: this.safety.allIncidents() };
  }

  @Post('incidents/:id/resolve')
  async resolveIncident(@Headers('authorization') authHeader: string | undefined, @Param('id') id: string) {
    const actor = await this.requireOps(authHeader);
    const incident = this.safety.resolveIncident(id);
    this.audit.record(actor, 'incident.resolve', 'incident', id, { state: incident.state });
    return { incident };
  }

  @Get('reconciliation')
  async reconciliation(@Headers('authorization') authHeader: string | undefined, @Query('date') requestedDate?: string) {
    await this.requireOps(authHeader);
    const date = requestedDate || nairobiDate(new Date().toISOString());
    const rides = this.booking.allRides().filter((r) => r.state === 'COMPLETED' && nairobiDate(r.createdAt) === date);
    const payments = this.payments.allPayments();
    const byMethod: Record<string, { rides: number; paid: number; amount: number }> = {};
    const mismatches: any[] = [];
    let paidAmount = 0;
    let paidCount = 0;
    for (const ride of rides) {
      const ridePayments = payments.filter((p) => p.rideId === ride.id);
      const successful = ridePayments.filter((p) => p.status === 'SUCCESS');
      const latest = ridePayments.sort((a, b) => b.createdAt - a.createdAt)[0];
      const method = ride.paymentMethod;
      byMethod[method] = byMethod[method] ?? { rides: 0, paid: 0, amount: 0 };
      byMethod[method].rides += 1;
      if (successful.length > 0) {
        paidCount += 1;
        paidAmount += ride.fare;
        byMethod[method].paid += 1;
        byMethod[method].amount += ride.fare;
      } else {
        mismatches.push({ rideId: ride.id, reason: 'unpaid', fare: ride.fare, paymentStatus: latest?.status ?? 'NONE', method });
      }
      if (successful.length > 1) {
        mismatches.push({ rideId: ride.id, reason: 'duplicate_payment', fare: ride.fare, count: successful.length });
      }
      for (const payment of successful) {
        if (payment.amount !== ride.fare) {
          mismatches.push({ rideId: ride.id, reason: 'amount_mismatch', fare: ride.fare, paymentAmount: payment.amount });
        }
      }
    }
    const grossFare = rides.reduce((sum, r) => sum + r.fare, 0);
    const commissionRate = 20;
    const commission = Math.round((paidAmount * commissionRate) / 100);
    return {
      date,
      currency: 'KES',
      completedRides: rides.length,
      grossFare,
      paidCount,
      paidAmount,
      unpaidCount: rides.length - paidCount,
      unpaidAmount: grossFare - paidAmount,
      byMethod,
      commission: { rate: commissionRate, gross: paidAmount, commission, net: paidAmount - commission },
      mismatches,
    };
  }

  @Get('documents')
  async documentsList(@Headers('authorization') authHeader?: string) {
    await this.requireOps(authHeader);
    return { documents: await this.documents.listAll() };
  }

  @Post('documents/:id/approve')
  async approveDocument(@Headers('authorization') authHeader: string | undefined, @Param('id') id: string) {
    const actor = await this.requireOps(authHeader);
    const document = await this.documents.review(id, actor.id, 'APPROVED');
    this.audit.record(actor, 'document.approve', 'driver_document', id, { type: document.type });
    return { document };
  }

  @Post('documents/:id/reject')
  async rejectDocument(
    @Headers('authorization') authHeader: string | undefined,
    @Param('id') id: string,
    @Body() body: { reason?: string },
  ) {
    const actor = await this.requireOps(authHeader);
    const document = await this.documents.review(id, actor.id, 'REJECTED', body?.reason);
    this.audit.record(actor, 'document.reject', 'driver_document', id, { type: document.type, reason: body?.reason });
    return { document };
  }

  @Get('audit')
  async auditLog(@Headers('authorization') authHeader?: string) {
    await this.requireOps(authHeader);
    return { entries: await this.audit.list(100) };
  }

  @Get('scheduled')
  async scheduled(@Headers('authorization') authHeader?: string) {
    await this.requireOps(authHeader);
    return { scheduledRides: this.scheduling.allScheduledRides(), series: this.scheduling.allSeries() };
  }

  @Get('accounts')
  async accountsList(@Headers('authorization') authHeader?: string) {
    await this.requireOps(authHeader);
    const accounts: Array<any> = await this.accounts.list();
    const known = new Set(accounts.map((a) => a.userId));
    // Riders who booked before self sign-up existed still appear on the dashboard.
    const rideCounts = new Map<string, { phone: string; rides: number }>();
    for (const ride of this.booking.allRides()) {
      const entry = rideCounts.get(ride.riderId) ?? { phone: ride.riderPhone, rides: 0 };
      entry.rides += 1;
      rideCounts.set(ride.riderId, entry);
    }
    const bookingUsers = await this.auth.findUsersByPhones(
      [...rideCounts.values()].map((info) => info.phone),
    );
    for (const [userId, info] of rideCounts.entries()) {
      if (known.has(userId)) continue;
      accounts.push({
        id: `ra_ride_${userId}`,
        userId,
        name: bookingUsers.get(info.phone)?.name?.trim() || `Rider ${info.phone.slice(-4)}`,
        phone: info.phone,
        status: 'active',
        createdAt: new Date().toISOString(),
        signupSource: 'booking',
        hasPin: false,
      });
    }
    return { accounts };
  }

  @Post('accounts/:id/pin')
  async setRiderPin(
    @Headers('authorization') authHeader: string | undefined,
    @Param('id') id: string,
    @Body() body: { pin: string },
  ) {
    const actor = await this.requireOps(authHeader);
    const pin = (body?.pin ?? '').trim();
    if (!/^\d{4,6}$/.test(pin)) {
      throw new BadRequestException({ code: 'PIN_INVALID', message: 'PIN must be 4–6 digits.' });
    }
    const account = await this.accounts.setPin(id, pin);
    this.audit.record(actor, 'rider.pin', 'rider_account', id, {});
    return { account: { ...account, pinHash: undefined, hasPin: true } };
  }

  @Post('accounts/:id/request-pin-reset')
  async requestRiderPinReset(
    @Headers('authorization') authHeader: string | undefined,
    @Param('id') id: string,
  ) {
    const actor = await this.requireOps(authHeader);
    const account = await this.accounts.requestPinReset(id, true);
    this.audit.record(actor, 'rider.pin_reset_requested', 'rider_account', id, {});
    return { account: { ...account, pinHash: undefined, hasPin: !!account.pinHash } };
  }

  @Post('accounts/:id/status')
  async setAccountStatus(
    @Headers('authorization') authHeader: string | undefined,
    @Param('id') id: string,
    @Body() body: { status: 'active' | 'suspended' },
  ) {
    const actor = await this.requireOps(authHeader);
    const account = await this.accounts.setStatus(id, body.status);
    this.audit.record(actor, 'account.status', 'rider_account', id, { status: body.status });
    return { account };
  }

  @Get('drivers')
  async drivers(@Headers('authorization') authHeader?: string) {
    await this.requireOps(authHeader);
    return { drivers: await this.driver.listDrivers() };
  }

  @Post('drivers')
  async createDriver(
    @Headers('authorization') authHeader: string | undefined,
    @Body() body: {
      name: string;
      phone: string;
      vehicle: string;
      plate: string;
      rating?: number;
      etaMin?: number;
      active?: boolean;
      pin?: string;
    },
  ) {
    const actor = await this.requireOps(authHeader);
    const driver = await this.driver.createDriver({
      phone: body.phone,
      name: body.name,
      vehicle: body.vehicle,
      plate: body.plate,
      rating: body.rating,
      etaMin: body.etaMin,
      pin: body.pin,
    });
    this.audit.record(actor, 'driver.create', 'driver', driver.driverId, { name: body.name, phone: body.phone });
    return { driver };
  }

  @Patch('drivers/:id')
  async updateDriver(
    @Headers('authorization') authHeader: string | undefined,
    @Param('id') id: string,
    @Body() body: {
      name?: string;
      vehicle?: string;
      plate?: string;
      rating?: number;
      etaMin?: number;
      active?: boolean;
    },
  ) {
    const actor = await this.requireOps(authHeader);
    const result = await this.driver.updateDriver(id, body);
    this.audit.record(actor, 'driver.update', 'driver', id, body);
    return result;
  }

  @Post('drivers/:id/active')
  async setDriverActive(
    @Headers('authorization') authHeader: string | undefined,
    @Param('id') id: string,
    @Body() body: { active: boolean },
  ) {
    const actor = await this.requireOps(authHeader);
    const result = await this.driver.setDriverActive(id, body.active);
    this.audit.record(actor, 'driver.active', 'driver', id, { active: body.active });
    return result;
  }

  @Post('drivers/:id/pin')
  async setDriverPin(
    @Headers('authorization') authHeader: string | undefined,
    @Param('id') id: string,
    @Body() body: { pin: string },
  ) {
    const actor = await this.requireOps(authHeader);
    const pin = (body?.pin ?? '').trim();
    if (!/^\d{4,6}$/.test(pin)) {
      throw new BadRequestException({ code: 'PIN_INVALID', message: 'PIN must be 4–6 digits.' });
    }
    const result = await this.driver.setDriverPin(id, pin);
    this.audit.record(actor, 'driver.pin', 'driver', id, {});
    return result;
  }

  @Delete('accounts/:id')
  async deleteAccount(@Headers('authorization') authHeader: string | undefined, @Param('id') id: string) {
    const actor = await this.requireOps(authHeader);
    const result = await this.accounts.deleteAccount(id);
    this.audit.record(actor, 'account.delete', 'rider_account', id, {});
    return result;
  }

  @Delete('drivers/:id')
  async deleteDriver(@Headers('authorization') authHeader: string | undefined, @Param('id') id: string) {
    const actor = await this.requireOps(authHeader);
    const result = await this.driver.deleteDriver(id);
    this.audit.record(actor, 'driver.delete', 'driver', id, {});
    return result;
  }

  private async requireOps(authHeader?: string) {
    if (!authHeader?.startsWith('Bearer ')) throw new UnauthorizedException({ code: 'ACCESS_MISSING' });
    const user = await this.auth.verifyAccess(authHeader.slice('Bearer '.length));
    const allowList = this.config.get<string[]>('dispatchPhones') ?? [];
    const builtInAdmin = this.config.get<string>('admin.phone') ?? '';
    // The built-in dispatch account is always allowed; other phones must be allow-listed.
    if (user.phone !== builtInAdmin && allowList.length > 0 && !allowList.includes(user.phone)) {
      throw new ForbiddenException({ code: 'DISPATCH_FORBIDDEN', message: 'This account is not allowed to use dispatch' });
    }
    if (user.phone !== builtInAdmin && allowList.length === 0) {
      throw new ForbiddenException({ code: 'DISPATCH_FORBIDDEN', message: 'This account is not allowed to use dispatch' });
    }
    return user;
  }
}

function nairobiDate(iso: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Africa/Nairobi',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(new Date(iso));
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? '00';
  return `${get('year')}-${get('month')}-${get('day')}`;
}
