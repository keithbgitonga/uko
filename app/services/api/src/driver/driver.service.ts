import { BadRequestException, Injectable, NotFoundException, OnModuleInit } from '@nestjs/common';
import { randomInt, randomUUID, scryptSync, timingSafeEqual, randomBytes } from 'node:crypto';
import { BookingService, Ride, Stop, computeFare, MINIMUM_FARE } from '../booking/booking.service';
import { ConfigService } from '@nestjs/config';
import { DocumentsService } from '../documents/documents.service';
import { NotificationsService } from '../notifications/notifications.service';
import { PersistenceService } from '../persistence/persistence.service';
import { AuthService } from '../identity/auth.service';

export interface DriverOffer {
  id: string;
  rideId: string;
  driverId: string;
  riderName: string;
  pickup: Stop;
  dropoff: Stop;
  fare: number;
  currency: 'KES';
  distanceKm: number;
  durationMin: number;
  etaMin: number;
  createdAt: string;
}

export interface DriverShift {
  id: string;
  driverId: string;
  startedAt: string;
  endedAt?: string;
  online: boolean;
}

interface DriverTrip {
  id: string;
  rideId: string;
  driverId: string;
  riderName: string;
  pickup: Stop;
  dropoff: Stop;
  fare: number;
  currency: 'KES';
  pickupCode: string;
  state: 'ACCEPTED' | 'ARRIVED' | 'IN_PROGRESS' | 'COMPLETED' | 'CANCELLED';
  events: { at: string; state: string; note?: string }[];
  createdAt: string;
}

/**
 * Driver matching over the shared booking store. Offers are real pending
 * rider rides; accepting one assigns the driver to that ride, so both apps
 * follow the same record. Postgres-backed repositories arrive in the DB sprint.
 */
@Injectable()
export class DriverService implements OnModuleInit {
  private online = new Map<string, boolean>();
  private rejected = new Map<string, Set<string>>();
  private trips = new Map<string, DriverTrip[]>();
  private shifts = new Map<string, DriverShift>();
  private breadcrumbs = new Map<string, { lat: number; lng: number; at: number }[]>();

  constructor(
    private readonly booking: BookingService,
    private readonly persistence: PersistenceService,
    private readonly notifications: NotificationsService,
    private readonly documents: DocumentsService,
    private readonly config: ConfigService,
    private readonly auth: AuthService,
  ) {}

  async onModuleInit(): Promise<void> {
    const trips = await this.persistence.load<DriverTrip>('driver_trip');
    for (const trip of trips.values()) {
      const list = this.trips.get(trip.driverId) ?? [];
      list.push(trip);
      this.trips.set(trip.driverId, list);
    }
    const states = await this.persistence.load<{ driverId: string; online: boolean; updatedAt?: string }>('driver_status');
    for (const state of states.values()) this.online.set(state.driverId, state.online);
    const rejections = await this.persistence.load<{ driverId: string; rideId: string }>('driver_rejection');
    for (const rejection of rejections.values()) {
      const set = this.rejected.get(rejection.driverId) ?? new Set<string>();
      set.add(rejection.rideId);
      this.rejected.set(rejection.driverId, set);
    }
    this.shifts = await this.persistence.load<DriverShift>('driver_shift');
    // Document gate: an online state persisted before vetting must not bypass
    // the requirement after a restart.
    if (this.config.get<boolean>('documents.required')) {
      for (const [driverId, isOnline] of [...this.online.entries()]) {
        if (isOnline && !(await this.documents.canGoOnline(driverId))) {
          this.online.set(driverId, false);
          this.persistence.persist('driver_status', driverId, { driverId, online: false });
        }
      }
    }
    // If the driver is online but no open shift survived (e.g. a restart),
    // open one from the last availability update so online time keeps counting.
    for (const [driverId, isOnline] of this.online.entries()) {
      if (!isOnline || this.openShift(driverId)) continue;
      const state = states.get(driverId);
      const shift: DriverShift = {
        id: `sh_${randomUUID()}`,
        driverId,
        startedAt: state?.updatedAt ?? new Date().toISOString(),
        online: true,
      };
      this.shifts.set(shift.id, shift);
      this.persistence.persist('driver_shift', shift.id, shift);
    }
  }

  status(driverId: string) {
    let activeTrip = this.currentTrip(driverId);
    if (activeTrip) {
      const ride = this.booking.findRideById(activeTrip.rideId);
      if (ride?.state === 'CANCELLED' && activeTrip.state !== 'CANCELLED') {
        activeTrip.state = 'CANCELLED';
        activeTrip.events.push({ at: new Date().toISOString(), state: 'CANCELLED', note: 'Rider or dispatch cancelled the ride' });
        this.persistence.persist('driver_trip', activeTrip.id, activeTrip);
      }
      if (activeTrip.state === 'CANCELLED') activeTrip = undefined;
    }
    return {
      online: this.online.get(driverId) ?? false,
      activeTrip,
      offers: activeTrip ? [] : this.offersFor(driverId),
    };
  }

  async setOnline(driverId: string, isOnline: boolean) {
    if (isOnline) await this.documents.assertCanGoOnline(driverId);
    const wasOnline = this.online.get(driverId) ?? false;
    this.online.set(driverId, isOnline);
    this.persistence.persist('driver_status', driverId, { driverId, online: isOnline });
    if (isOnline && !wasOnline) {
      const shift: DriverShift = {
        id: `sh_${randomUUID()}`,
        driverId,
        startedAt: new Date().toISOString(),
        online: true,
      };
      this.shifts.set(shift.id, shift);
      this.persistence.persist('driver_shift', shift.id, shift);
    } else if (!isOnline && wasOnline) {
      const openShift = this.openShift(driverId);
      if (openShift) {
        openShift.endedAt = new Date().toISOString();
        openShift.online = false;
        this.persistence.persist('driver_shift', openShift.id, openShift);
      }
    }
    return this.status(driverId);
  }

  shiftSummary(driverId: string) {
    const today = nairobiDate(new Date().toISOString());
    const cutoffs = todayBounds();
    let onlineMinutes = 0;
    for (const shift of this.shifts.values()) {
      if (shift.driverId !== driverId) continue;
      const started = new Date(shift.startedAt).getTime();
      const ended = shift.endedAt ? new Date(shift.endedAt).getTime() : Date.now();
      const from = Math.max(started, cutoffs.start);
      const to = Math.min(ended, cutoffs.end);
      if (to > from) onlineMinutes += Math.round((to - from) / 60000);
    }
    const earnings = this.earnings(driverId);
    const open = this.openShift(driverId);
    return {
      online: this.online.get(driverId) ?? false,
      onShiftSince: open?.startedAt,
      onlineMinutesToday: onlineMinutes,
      tripsToday: earnings.today.trips,
      grossToday: earnings.today.gross,
      commissionToday: earnings.today.commission,
      netToday: earnings.today.net,
      currency: 'KES',
      commissionPercent: earnings.commissionPercent,
    };
  }

  private openShift(driverId: string): DriverShift | undefined {
    return [...this.shifts.values()]
      .filter((s) => s.driverId === driverId && !s.endedAt)
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
  }

  offersFor(driverId: string): DriverOffer[] {
    if (!(this.online.get(driverId) ?? false)) return [];
    if (this.currentTrip(driverId)) return [];
    const rejected = this.rejected.get(driverId) ?? new Set<string>();
    return this.booking
      .pendingRides()
      .filter((ride) => !rejected.has(ride.id))
      .map((ride) => this.toOffer(driverId, ride));
  }

  async acceptOffer(driverUserId: string, offerId: string): Promise<DriverTrip> {
    if (!(this.online.get(driverUserId) ?? false)) throw new BadRequestException({ code: 'DRIVER_OFFLINE' });
    if (this.currentTrip(driverUserId)) throw new BadRequestException({ code: 'TRIP_ALREADY_ACTIVE' });
    const offer = this.offersFor(driverUserId).find((o) => o.id === offerId);
    if (!offer) throw new NotFoundException({ code: 'OFFER_NOT_FOUND' });
    const ride = this.booking.findRide(offer.rideId);

    const trip: DriverTrip = {
      id: `t_${randomUUID()}`,
      rideId: ride.id,
      driverId: driverUserId,
      riderName: offer.riderName,
      pickup: ride.pickup,
      dropoff: ride.dropoff,
      fare: ride.fare,
      currency: 'KES',
      pickupCode: String(randomInt(1000, 10000)),
      state: 'ACCEPTED',
      events: [{ at: new Date().toISOString(), state: 'ACCEPTED', note: 'Trip accepted' }],
      createdAt: new Date().toISOString(),
    };

    // Assign the driver to the rider's ride — this is the shared record.
    this.booking.assignDriver(ride.id, await this.driverProfile(driverUserId), trip.id, trip.pickupCode);

    const trips = this.trips.get(driverUserId) ?? [];
    trips.push(trip);
    this.trips.set(driverUserId, trips);
    this.persistence.persist('driver_trip', trip.id, trip);
    void this.notifications.send(
      driverUserId,
      'Trip accepted',
      `${ride.pickup.address} → ${ride.dropoff.address} · KES ${ride.fare}`,
      { tripId: trip.id, rideId: ride.id, type: 'TRIP_ACCEPTED' },
    );
    return trip;
  }

  rejectOffer(driverId: string, offerId: string) {
    const offer = this.offersFor(driverId).find((o) => o.id === offerId);
    if (offer) {
      const rejected = this.rejected.get(driverId) ?? new Set<string>();
      rejected.add(offer.rideId);
      this.rejected.set(driverId, rejected);
      this.persistence.persist('driver_rejection', `${driverId}:${offer.rideId}`, { driverId, rideId: offer.rideId });
    }
    return this.status(driverId);
  }

  onlineDriverCount(): number {
    return [...this.online.entries()].filter(([, online]) => online).length;
  }

  earnings(driverId: string) {
    const completed = (this.trips.get(driverId) ?? []).filter((t) => t.state === 'COMPLETED');
    const today = nairobiDate(new Date().toISOString());
    const todayTrips = completed.filter((t) => nairobiDate(t.createdAt) === today);
    return {
      currency: 'KES' as const,
      commissionPercent: 20,
      today: this.summarize(todayTrips),
      lifetime: this.summarize(completed),
    };
  }

  private summarize(trips: DriverTrip[]) {
    const gross = trips.reduce((sum, t) => sum + t.fare, 0);
    const commission = Math.round(gross * 0.2);
    return { trips: trips.length, gross, commission, net: gross - commission };
  }

  /** Record a GPS breadcrumb while the driver is on an active trip (final-fare accuracy). */
  recordBreadcrumb(driverId: string, lat: number, lng: number): void {
    const trip = this.currentTrip(driverId);
    if (trip?.state !== 'IN_PROGRESS') return;
    const trail = this.breadcrumbs.get(driverId) ?? [];
    if (trail.length < 5000) trail.push({ lat, lng, at: Date.now() });
    this.breadcrumbs.set(driverId, trail);
  }

  currentTrip(driverId: string): DriverTrip | null {
    const trips = this.trips.get(driverId) ?? [];
    return [...trips].reverse().find((t) => t.state !== 'COMPLETED' && t.state !== 'CANCELLED') ?? null;
  }

  getTrip(driverId: string, tripId: string): DriverTrip {
    const trip = (this.trips.get(driverId) ?? []).find((t) => t.id === tripId);
    if (!trip) throw new NotFoundException({ code: 'TRIP_NOT_FOUND' });
    return trip;
  }

  cancelTrip(driverId: string, tripId: string, reason?: string): DriverTrip {
    const trip = (this.trips.get(driverId) ?? []).find((t) => t.id === tripId);
    if (!trip) throw new NotFoundException({ code: 'TRIP_NOT_FOUND' });
    if (['COMPLETED', 'CANCELLED'].includes(trip.state)) {
      throw new BadRequestException({ code: 'TRIP_NOT_CANCELLABLE' });
    }
    trip.state = 'CANCELLED';
    trip.events.push({ at: new Date().toISOString(), state: 'CANCELLED', note: reason ?? 'Cancelled by driver' });
    this.booking.cancelRideByDriver(trip.rideId, reason);
    this.persistence.persist('driver_trip', trip.id, trip);
    return trip;
  }

  advanceTrip(driverId: string, tripId: string, action: 'arrived' | 'start' | 'complete', pickupCode?: string): DriverTrip {
    const trip = (this.trips.get(driverId) ?? []).find((t) => t.id === tripId);
    if (!trip) throw new NotFoundException({ code: 'TRIP_NOT_FOUND' });
    if (action === 'arrived' && trip.state === 'ACCEPTED') {
      trip.state = 'ARRIVED';
      trip.events.push({ at: new Date().toISOString(), state: 'ARRIVED', note: 'Driver arrived at pickup' });
      this.booking.updateRideForDriver(trip.rideId, 'ARRIVED');
    } else if (action === 'start' && trip.state === 'ARRIVED') {
      if (!pickupCode) {
        throw new BadRequestException({ code: 'PICKUP_CODE_REQUIRED', message: 'Enter the rider pickup code before starting the trip.' });
      }
      if (pickupCode !== trip.pickupCode) {
        throw new BadRequestException({ code: 'PICKUP_CODE_INVALID', message: 'That pickup code does not match the rider. Ask the rider to confirm it.' });
      }
      trip.state = 'IN_PROGRESS';
      trip.events.push({ at: new Date().toISOString(), state: 'IN_PROGRESS', note: 'Trip started' });
      this.booking.updateRideForDriver(trip.rideId, 'IN_PROGRESS');
    } else if (action === 'complete' && trip.state === 'IN_PROGRESS') {
      trip.state = 'COMPLETED';
      const finalFare = this.settleFare(driverId, trip);
      trip.fare = finalFare;
      trip.events.push({ at: new Date().toISOString(), state: 'COMPLETED', note: `Trip completed · final fare KES ${finalFare}` });
      this.breadcrumbs.delete(driverId);
      this.booking.updateRideForDriver(trip.rideId, 'COMPLETED', finalFare);
    } else {
      throw new BadRequestException({ code: 'INVALID_TRIP_TRANSITION', message: `Cannot ${action} from ${trip.state}` });
    }
    this.persistence.persist('driver_trip', trip.id, trip);
    const fare = trip.fare;
    const messages: Record<string, { title: string; body: string }> = {
      ARRIVED: { title: 'At pickup', body: 'Rider has been notified. Ask the rider for their pickup code before starting.' },
      IN_PROGRESS: { title: 'Trip started', body: `${trip.pickup.address} → ${trip.dropoff.address}` },
      COMPLETED: { title: 'Trip completed', body: `Net KES ${Math.round(fare * 0.8)} after commission. Nice work.` },
    };
    const message = messages[action.toUpperCase() === 'ARRIVED' ? 'ARRIVED' : action === 'start' ? 'IN_PROGRESS' : 'COMPLETED'];
    if (message) void this.notifications.send(driverId, message.title, message.body, { tripId: trip.id, type: action });
    return trip;
  }

  /**
   * Accurate final fare from the driver's actual GPS breadcrumbs, capped at the
   * quoted estimate so the rider never pays more than the price they accepted.
   */
  private settleFare(driverId: string, trip: DriverTrip): number {
    const estimate = trip.fare;
    try {
      const trail = this.breadcrumbs.get(driverId) ?? [];
      const startEvent = trip.events.find((e) => e.state === 'IN_PROGRESS');
      if (trail.length < 2 || !startEvent) return estimate;
      let km = haversineKm(trip.pickup, { lat: trail[0].lat, lng: trail[0].lng });
      for (let i = 1; i < trail.length; i++) {
        km += haversineKm(
          { lat: trail[i - 1].lat, lng: trail[i - 1].lng },
          { lat: trail[i].lat, lng: trail[i].lng },
        );
      }
      km += haversineKm({ lat: trail[trail.length - 1].lat, lng: trail[trail.length - 1].lng }, trip.dropoff);
      const minutes = Math.max(1, Math.round((Date.now() - new Date(startEvent.at).getTime()) / 60000));
      const actual = computeFare(km, minutes);
      return Math.max(MINIMUM_FARE, Math.min(estimate, Math.round(actual)));
    } catch {
      return estimate;
    }
  }

  private toOffer(driverId: string, ride: Ride): DriverOffer {
    const km = haversineKm(ride.pickup, ride.dropoff);
    return {
      id: `o_${ride.id}`,
      rideId: ride.id,
      driverId,
      riderName: `Rider ${ride.riderPhone.slice(-4)}`,
      pickup: ride.pickup,
      dropoff: ride.dropoff,
      fare: ride.fare,
      currency: 'KES',
      distanceKm: Number(km.toFixed(1)),
      durationMin: Math.max(4, Math.round((km / 22) * 60)),
      etaMin: 2,
      createdAt: ride.createdAt,
    };
  }

  /** Admin: create a new driver account */
  async createDriver(data: {
    phone: string;
    name: string;
    vehicle: string;
    plate: string;
    rating?: number;
    etaMin?: number;
    pin?: string;
  }): Promise<{ driverId: string; userId: string; phone: string; name: string }> {
    const driverId = `drv_${randomUUID()}`;
    // Create/link the login user so this driver can sign in to the driver app.
    const user = await this.auth.ensureDriverLogin(data.phone, data.name);
    const profile = {
      driverId,
      userId: user.id,
      phone: data.phone,
      name: data.name,
      vehicle: data.vehicle,
      plate: data.plate,
      rating: data.rating ?? 4.5,
      etaMin: data.etaMin ?? 2,
      active: true,
      pinHash: hashPin(data.pin ?? DEFAULT_DRIVER_PIN),
      createdAt: new Date().toISOString(),
    };
    await this.persistence.persist('driver_profile', driverId, profile);
    return { driverId, userId: user.id, phone: data.phone, name: data.name };
  }

  /** Admin: list all drivers */
  async listDrivers(): Promise<Array<{
    driverId: string;
    userId?: string;
    phone: string;
    name: string;
    vehicle: string;
    plate: string;
    rating: number;
    etaMin: number;
    active: boolean;
    createdAt: string;
  }>> {
    const all = await this.persistence.load<any>('driver_profile');
    return Array.from(all.values()).map((d: any) => ({
      driverId: d.driverId,
      userId: d.userId,
      phone: d.phone ?? '',
      name: d.name,
      vehicle: d.vehicle,
      plate: d.plate,
      rating: d.rating ?? 4.5,
      etaMin: d.etaMin ?? 2,
      active: d.active ?? true,
      createdAt: d.createdAt,
    }));
  }

  /** Admin: update driver details */
  async updateDriver(driverId: string, data: Partial<{
    name: string;
    vehicle: string;
    plate: string;
    rating: number;
    etaMin: number;
    active: boolean;
  }>): Promise<{ success: boolean }> {
    const all = await this.persistence.load<any>('driver_profile');
    const existing = all.get(driverId);
    if (!existing) throw new NotFoundException({ code: 'DRIVER_NOT_FOUND' });
    await this.persistence.persist('driver_profile', driverId, { ...existing, ...data });
    return { success: true };
  }

  /** Admin: deactivate/activate driver */
  async setDriverActive(driverId: string, active: boolean): Promise<{ success: boolean }> {
    const all = await this.persistence.load<any>('driver_profile');
    const existing = all.get(driverId);
    if (!existing) throw new NotFoundException({ code: 'DRIVER_NOT_FOUND' });
    await this.persistence.persist('driver_profile', driverId, { ...existing, active });
    if (!active) {
      this.online.set(driverId, false);
      await this.persistence.persist('driver_status', driverId, { driverId, online: false });
    }
    return { success: true };
  }

  /**
   * Admin: permanently delete a driver. Blocked while a trip is active.
   * The driver's user login is marked deleted (trip history is kept), and the
   * profile record is removed so they can no longer sign in.
   */
  async deleteDriver(driverId: string): Promise<{ success: boolean }> {
    const all = await this.persistence.load<any>('driver_profile');
    const existing = all.get(driverId);
    if (!existing) throw new NotFoundException({ code: 'DRIVER_NOT_FOUND' });
    const loginKey = existing.userId ?? driverId;
    if (this.currentTrip(loginKey)) {
      throw new BadRequestException({ code: 'TRIP_ALREADY_ACTIVE', message: 'Finish or cancel the active trip before deleting this driver.' });
    }
    await this.persistence.delete('driver_profile', driverId);
    if (existing.phone) await this.auth.markUserDeletedByPhone(existing.phone);
    this.online.delete(loginKey);
    this.rejected.delete(loginKey);
    this.trips.delete(loginKey);
    for (const [id, shift] of this.shifts.entries()) {
      if (shift.driverId === driverId) this.shifts.delete(id);
    }
    return { success: true };
  }

  /**
   * Driver app PIN login. Returns the linked user when the phone is an active
   * admin-created driver and the PIN matches; otherwise null.
   */
  async verifyDriverPin(phone: string, pin: string): Promise<{ user: any; profile: any } | null> {
    const all = await this.persistence.load<any>('driver_profile');
    const profile = Array.from(all.values()).find((d: any) => d.phone === phone && d.active !== false);
    if (profile) {
      if (!verifyPin(pin, profile.pinHash)) return null;
      const user = await this.auth.findUserByPhone(phone);
      return user ? { user, profile } : null;
    }
    return null;
  }

  /** Admin: set or reset a driver PIN. */
  async setDriverPin(driverId: string, pin: string): Promise<{ success: boolean }> {
    const all = await this.persistence.load<any>('driver_profile');
    const existing = all.get(driverId);
    if (!existing) throw new NotFoundException({ code: 'DRIVER_NOT_FOUND' });
    await this.persistence.persist('driver_profile', driverId, { ...existing, pinHash: hashPin(pin) });
    return { success: true };
  }

  /**
   * Resolve the driver profile for a signed-in user. Driver state is keyed by the
   * login user id, while profiles are stored by driverId, so look up by userId.
   * Falls back to a neutral profile only when no admin-created driver exists.
   */
  private async driverProfile(driverUserId: string) {
    const all = await this.persistence.load<any>('driver_profile');
    const profile = Array.from(all.values()).find((d: any) => d.userId === driverUserId)
      ?? Array.from(all.values()).find((d: any) => d.driverId === driverUserId);
    if (profile) {
      const phone = String(profile.phone ?? '');
      return {
        driverId: profile.driverId,
        userId: profile.userId,
        name: profile.name ?? 'Driver',
        vehicle: profile.vehicle ?? 'Boda',
        plate: profile.plate ?? '',
        rating: profile.rating ?? 4.5,
        etaMin: profile.etaMin ?? 2,
        phoneMasked: phone ? `${phone.slice(0, 6)}****${phone.slice(-3)}` : '',
      };
    }
    return {
      driverId: driverUserId,
      name: 'Driver',
      vehicle: 'Boda',
      plate: '',
      rating: 4.5,
      etaMin: 2,
      phoneMasked: '',
    };
  }
}


function todayBounds(): { start: number; end: number } {
  const now = new Date();
  const date = nairobiDate(now.toISOString());
  const start = new Date(`${date}T00:00:00+03:00`).getTime();
  return { start, end: start + 24 * 3600 * 1000 };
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

function haversineKm(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const R = 6371;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLng = ((b.lng - a.lng) * Math.PI) / 180;
  const lat1 = (a.lat * Math.PI) / 180;
  const lat2 = (b.lat * Math.PI) / 180;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}


const DEFAULT_DRIVER_PIN = '1234';

function hashPin(pin: string): string {
  const salt = randomBytes(16).toString('hex');
  const hash = scryptSync(pin, salt, 32).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPin(pin: string, stored: string | undefined): boolean {
  if (!stored || !stored.includes(':')) return false;
  const [salt, hash] = stored.split(':');
  try {
    const expected = Buffer.from(hash, 'hex');
    const actual = scryptSync(pin, salt, expected.length);
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}
