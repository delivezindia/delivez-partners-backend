import { HttpStatus, Injectable } from '@nestjs/common';
import { randomInt } from 'node:crypto';
import type { Prisma, RiderApplication, RiderApplicationStatus, RiderDocument } from '@delivez/db';
import { PrismaService } from '../../prisma/prisma.service';
import { ApiError } from '../../common/api-exception.filter';
import { AuditService } from '../../events/audit.service';
import { StorageService } from '../files/storage.service';
import {
  DOC_APP_ID,
  hyperlocalVehicle,
  jobEligible,
  optionLabel,
  requiredDocuments,
  RIDER_OPTIONS,
  STEP_NAMES,
  STEPS,
  type DocType,
  type JobType,
  type LegalVehicle,
  type PersonalInfo,
  type StepName,
  type TrainingRole,
  type WorkTech,
} from './rider-options';

/** Where the app should go after login (matches the app's routes). */
export type RiderNext = 'REGISTER' | 'STATUS' | 'HOME' | 'RESTRICTED';

const EDITABLE = ['DRAFT', 'CHANGES_REQUESTED'] as const;
type AppWithDocs = RiderApplication & {
  rider: { id: string; riderCode: string; status: string; suspendReason: string | null; assignedModule: string | null; hubName: string | null; documents: RiderDocument[] };
};

/** The saved answer of a step, only when it still passes today's rules (older drafts must be filled again). */
export function stepValue<S extends StepName>(app: RiderApplication, step: S) {
  const raw = app[STEPS[step].field];
  if (raw == null) return null;
  const r = STEPS[step].schema.safeParse(raw);
  return r.success ? r.data : null;
}

/** Hyperlocal is asked only when the rider chose the Hyperlocal service. */
export function applicableSteps(app: RiderApplication): StepName[] {
  const services = (stepValue(app, 'work-tech') as WorkTech | null)?.services ?? [];
  return STEP_NAMES.filter((s) => s !== 'hyperlocal' || services.includes('HYPERLOCAL'));
}

/** Job types the rider's vehicle can't take. A company vehicle must fit every job type; an own vehicle may wait for approval. */
export function ineligibleJobs(app: RiderApplication) {
  const v = stepValue(app, 'legal-vehicle') as LegalVehicle | null;
  const h = stepValue(app, 'hyperlocal') as { jobTypes: JobType[] } | null;
  if (!v || !h) return [];
  const vehicle = hyperlocalVehicle(v);
  return h.jobTypes.filter((j) => !jobEligible(j, vehicle));
}

/** What is still missing before the application can be sent, in flow order. Shared with the admin view. */
export function missingItems(app: RiderApplication, docs: Pick<RiderDocument, 'type' | 'status'>[]) {
  const applicable = applicableSteps(app);
  const steps = applicable.filter((s) => stepValue(app, s) == null);
  const legal = stepValue(app, 'legal-vehicle') as LegalVehicle | null;
  const companyBlocked = legal?.vehicleProvider === 'COMPANY_PROVIDED' && applicable.includes('hyperlocal') ? ineligibleJobs(app) : [];
  if (companyBlocked.length && !steps.includes('hyperlocal')) steps.push('hyperlocal');
  const need = requiredDocuments(legal?.vehicleProvider);
  const documents = need.filter((t) => !docs.some((d) => d.type === t && d.status !== 'REJECTED'));
  const rejected = docs.filter((d) => d.status === 'REJECTED').map((d) => d.type as DocType);
  // Plain sentences in flow order, like the app's RegistrationData.missingRequirements.
  const problems = [
    ...steps.map((s) =>
      s === 'hyperlocal' && companyBlocked.length
        ? `A company ${optionLabel('vehicleCategories', legal?.vehicleCategory).toLowerCase()} cannot take: ${companyBlocked.map((j) => optionLabel('hyperlocalJobTypes', j)).join(', ')}.`
        : `Complete: ${STEPS[s].title}.`,
    ),
    ...(documents.length ? [`Attach: ${documents.map((d) => optionLabel('documentTypes', d)).join(', ')}.`] : []),
    ...(rejected.length ? [`Upload again: ${rejected.map((d) => optionLabel('documentTypes', d)).join(', ')}.`] : []),
  ];
  return { steps, documents, requiredDocuments: need, applicableSteps: applicable, problems };
}

/** The app's ApplicationStatus values. */
const APP_STATUS: Record<RiderApplicationStatus, string | null> = {
  DRAFT: null,
  SUBMITTED: 'underReview',
  UNDER_REVIEW: 'underReview',
  CHANGES_REQUESTED: 'actionRequired',
  APPROVED: 'approved',
  REJECTED: 'rejected',
};
const DOC_STATUS = { PENDING: 'Awaiting review', VERIFIED: 'Verified', REJECTED: 'Rejected' } as Record<string, string>;

@Injectable()
export class RiderRegistrationService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly audit: AuditService,
  ) {}

  /**
   * The app calls this right after the code is verified. next = REGISTER (no account yet → registration flow),
   * STATUS (sent, waiting for ops), HOME (approved: `account` holds the module and profile), RESTRICTED (on hold).
   */
  async me(userId: string) {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { id: true, phone: true, fullName: true, email: true } });
    const app = await this.load(userId);
    if (!app) return { next: 'REGISTER' as RiderNext, user, rider: null, application: null, applicationRecord: null, account: null, workProfile: null };
    const r = app.rider;
    const next: RiderNext =
      r.status === 'SUSPENDED' ? 'RESTRICTED' : app.status === 'APPROVED' ? 'HOME' : (EDITABLE as readonly string[]).includes(app.status) ? 'REGISTER' : 'STATUS';
    return {
      next,
      user,
      rider: { id: r.id, riderCode: r.riderCode, status: r.status, restrictedReason: r.status === 'SUSPENDED' ? r.suspendReason : null },
      application: this.view(app),
      applicationRecord: this.record(app),
      account: app.status === 'APPROVED' || r.status === 'SUSPENDED' ? await this.account(app, user) : null,
      workProfile: this.workProfile(app),
    };
  }

  /** Opens (or returns) the rider's application. Safe to call twice. */
  async start(userId: string) {
    const existing = await this.load(userId);
    if (existing) return this.view(existing);
    for (let tries = 0; ; tries++) {
      try {
        await this.prisma.rider.create({
          data: { userId, riderCode: `DZR-${String(randomInt(0, 1_000_000)).padStart(6, '0')}`, status: 'ONBOARDING', application: { create: {} } },
        });
        break;
      } catch (e) {
        const code = (e as { code?: string; meta?: { target?: string[] | string } }).code;
        const target = String((e as { meta?: { target?: unknown } }).meta?.target ?? '');
        if (code === 'P2002' && target.includes('userId')) break; // a parallel call created it
        if (code !== 'P2002' || tries > 5) throw e; // riderCode clash: try another number
      }
    }
    const app = (await this.load(userId))!;
    await this.audit.log({ actorUserId: userId, actorType: 'USER', entity: 'RiderApplication', entityId: app.id, action: 'CREATE' });
    return this.view(app);
  }

  async get(userId: string) {
    return this.view(await this.editableOrAny(userId));
  }

  /** The app's ApplicationRecord: status, reviewer message, per-document results, assigned hub. */
  async status(userId: string) {
    const app = await this.editableOrAny(userId);
    const rec = this.record(app);
    if (!rec) throw new ApiError(HttpStatus.NOT_FOUND, 'NOT_SUBMITTED', 'This application has not been sent yet');
    return rec;
  }

  async saveStep(userId: string, step: StepName, body: unknown) {
    const app = await this.editable(userId);
    const parsed = STEPS[step].schema.safeParse(body ?? {});
    if (!parsed.success) throw new ApiError(HttpStatus.BAD_REQUEST, 'VALIDATION_FAILED', 'Please check the highlighted fields', parsed.error.flatten());
    if (step === 'hyperlocal') {
      // A company vehicle is known now: refuse job types it can never take (the app shows the same message).
      const legal = stepValue(app, 'legal-vehicle') as LegalVehicle | null;
      if (legal?.vehicleProvider === 'COMPANY_PROVIDED') {
        const vehicle = hyperlocalVehicle(legal);
        const bad = (parsed.data as { jobTypes: JobType[] }).jobTypes.filter((j) => !jobEligible(j, vehicle));
        if (bad.length) {
          const category = optionLabel('vehicleCategories', legal.vehicleCategory).toLowerCase();
          throw new ApiError(HttpStatus.BAD_REQUEST, 'VALIDATION_FAILED', 'Please check the highlighted fields', {
            formErrors: [],
            fieldErrors: { jobTypes: [`A company ${category} cannot take: ${bad.map((j) => optionLabel('hyperlocalJobTypes', j)).join(', ')}. Choose job types it is eligible for.`] },
          });
        }
      }
    }
    const data: Prisma.RiderApplicationUpdateInput = { [STEPS[step].field]: parsed.data as Prisma.InputJsonValue };
    if (step === 'personal-info') {
      // The service-area pincode decides the city (and which city team reviews the application).
      const pin = await this.prisma.pincode.findUnique({ where: { code: (parsed.data as PersonalInfo).pincode }, select: { cityId: true } });
      data.cityId = pin?.cityId ?? null;
    }
    let detached: string[] = [];
    if (step === 'legal-vehicle' && (parsed.data as LegalVehicle).vehicleProvider === 'COMPANY_PROVIDED') {
      // Company vehicle: the rider's own RC / insurance no longer apply (the app's clearOwnVehicleDetails).
      const gone = await this.prisma.riderDocument.findMany({ where: { riderId: app.riderId, type: { in: ['VEHICLE_RC', 'VEHICLE_INSURANCE'] } }, select: { type: true } });
      if (gone.length) await this.prisma.riderDocument.deleteMany({ where: { riderId: app.riderId, type: { in: ['VEHICLE_RC', 'VEHICLE_INSURANCE'] } } });
      detached = gone.map((d) => d.type);
    }
    await this.prisma.riderApplication.update({ where: { id: app.id }, data });
    return { ...this.view((await this.load(userId))!), ...(detached.length ? { detachedDocuments: detached } : {}) };
  }

  presignDocument(userId: string, type: DocType, contentType: string, size: number) {
    return this.editable(userId).then((app) => {
      this.assertDocApplies(app, type);
      return { type, ...this.storage.presignUpload(`riders/${app.riderId}/documents`, contentType, size) };
    });
  }

  /** Links an uploaded file to the application. Uploading the same type again replaces the old file. */
  async attachDocument(userId: string, type: DocType, fileKey: string) {
    const app = await this.editable(userId);
    this.assertDocApplies(app, type);
    if (!fileKey.startsWith(`riders/${app.riderId}/documents/`) || fileKey.includes('..')) {
      throw new ApiError(HttpStatus.BAD_REQUEST, 'FILE_KEY_INVALID', 'This file was not uploaded for your application');
    }
    const fileHash = await this.storage.hashOf(fileKey);
    if (!fileHash) throw new ApiError(HttpStatus.BAD_REQUEST, 'FILE_NOT_UPLOADED', 'Upload the file first, then attach it');
    const doc = await this.prisma.riderDocument.upsert({
      where: { riderId_type: { riderId: app.riderId, type } },
      create: { riderId: app.riderId, type, fileKey, fileHash },
      update: { fileKey, fileHash, status: 'PENDING', rejectReason: null, reviewedById: null, reviewedAt: null },
    });
    return this.docView(doc);
  }

  async removeDocument(userId: string, type: DocType) {
    const app = await this.editable(userId);
    await this.prisma.riderDocument.deleteMany({ where: { riderId: app.riderId, type } });
    return { removed: type };
  }

  /** Sends the application to ops. Everything must be filled and every required file attached. */
  async submit(userId: string, ip?: string) {
    const app = await this.editable(userId);
    const missing = missingItems(app, app.rider.documents);
    if (missing.steps.length || missing.documents.length) {
      throw new ApiError(HttpStatus.UNPROCESSABLE_ENTITY, 'APPLICATION_INCOMPLETE', missing.problems[0] ?? 'Complete every step and upload the required documents first', missing);
    }
    const now = new Date();
    const saved = await this.prisma.riderApplication.updateMany({
      where: { id: app.id, status: { in: [...EDITABLE] } },
      data: { status: 'SUBMITTED', submittedAt: now, consentAt: now },
    });
    if (!saved.count) throw new ApiError(HttpStatus.CONFLICT, 'APPLICATION_LOCKED', 'This application was already sent');
    await this.audit.log({ actorUserId: userId, actorType: 'USER', entity: 'RiderApplication', entityId: app.id, action: 'STATUS_CHANGE', before: { status: app.status }, after: { status: 'SUBMITTED' }, ip });
    const fresh = (await this.load(userId))!;
    return { ...this.view(fresh), applicationRecord: this.record(fresh) };
  }

  // ───────── helpers ─────────

  private load(userId: string): Promise<AppWithDocs | null> {
    return this.prisma.riderApplication.findFirst({
      where: { rider: { userId } },
      include: {
        rider: { select: { id: true, riderCode: true, status: true, suspendReason: true, assignedModule: true, hubName: true, documents: { orderBy: { type: 'asc' } } } },
      },
    }) as Promise<AppWithDocs | null>;
  }

  private async editableOrAny(userId: string) {
    const app = await this.load(userId);
    if (!app) throw new ApiError(HttpStatus.NOT_FOUND, 'NO_APPLICATION', 'Start your registration first');
    return app;
  }

  private async editable(userId: string) {
    const app = await this.editableOrAny(userId);
    if (app.rider.status === 'SUSPENDED') throw new ApiError(HttpStatus.FORBIDDEN, 'RIDER_SUSPENDED', 'Your account is restricted. Contact Delivez support.');
    if (!(EDITABLE as readonly string[]).includes(app.status)) {
      throw new ApiError(HttpStatus.CONFLICT, 'APPLICATION_LOCKED', app.status === 'APPROVED' ? 'Your application is already approved' : 'Your application is with the operations team');
    }
    return app;
  }

  /** RC and insurance belong to the rider's own vehicle; a company vehicle has none. */
  private assertDocApplies(app: RiderApplication, type: DocType) {
    const legal = stepValue(app, 'legal-vehicle') as LegalVehicle | null;
    if ((type === 'VEHICLE_RC' || type === 'VEHICLE_INSURANCE') && legal?.vehicleProvider === 'COMPANY_PROVIDED') {
      throw new ApiError(HttpStatus.BAD_REQUEST, 'DOCUMENT_NOT_NEEDED', 'A company-provided vehicle needs no RC or insurance from you');
    }
  }

  private docView(d: RiderDocument) {
    return {
      id: d.id,
      type: d.type,
      appId: DOC_APP_ID[d.type as DocType],
      status: d.status,
      rejectReason: d.rejectReason,
      uploadedAt: d.updatedAt,
      url: this.storage.signedReadUrl(d.fileKey, 5 * 60),
    };
  }

  private view(app: AppWithDocs) {
    const missing = missingItems(app, app.rider.documents);
    return {
      id: app.id,
      riderCode: app.rider.riderCode,
      status: app.status,
      editable: (EDITABLE as readonly string[]).includes(app.status) && app.rider.status !== 'SUSPENDED',
      reviewNote: app.reviewNote,
      submittedAt: app.submittedAt,
      reviewedAt: app.reviewedAt,
      steps: Object.fromEntries(STEP_NAMES.map((s) => [s, app[STEPS[s].field] ?? null])),
      documents: app.rider.documents.map((d) => this.docView(d)),
      missing,
      canSubmit: !missing.steps.length && !missing.documents.length,
    };
  }

  /** The app's ApplicationRecord (null while the application is a draft). */
  private record(app: AppWithDocs) {
    const status = APP_STATUS[app.status];
    if (!status || !app.submittedAt) return null;
    return {
      id: app.id,
      status,
      submittedAt: app.submittedAt,
      message: app.reviewNote ?? '',
      documentStatuses: Object.fromEntries(
        app.rider.documents.map((d) => [DOC_APP_ID[d.type as DocType], d.status === 'REJECTED' && d.rejectReason ? `Rejected: ${d.rejectReason}` : DOC_STATUS[d.status]]),
      ),
      assignedHub: app.status === 'APPROVED' ? (app.rider.hubName ?? '') : '',
    };
  }

  /** The app's AgentWorkProfile: who provides the vehicle, its category, work preference, own vehicle. */
  private workProfile(app: AppWithDocs) {
    const v = stepValue(app, 'legal-vehicle') as LegalVehicle | null;
    if (!v) return null;
    const w = stepValue(app, 'work-tech') as WorkTech | null;
    return {
      vehicleProvider: v.vehicleProvider,
      vehicleCategory: v.vehicleCategory,
      workPreference: w?.workPreference ?? null,
      ownVehicle:
        v.vehicleProvider === 'OWN_VEHICLE'
          ? { type: optionLabel('vehicleTypes', v.vehicleType), makeModel: v.vehicleMakeModel ?? '', registration: v.vehicleRegNumber ?? '' }
          : null,
    };
  }

  /** The app's AuthAccount: the module ops assigned, the agent profile, and why the account is on hold. */
  private async account(app: AppWithDocs, user: { phone: string; fullName: string | null; email: string | null }) {
    const p = stepValue(app, 'personal-info') as PersonalInfo | null;
    const w = stepValue(app, 'work-tech') as WorkTech | null;
    const v = stepValue(app, 'legal-vehicle') as LegalVehicle | null;
    const t = stepValue(app, 'training-role') as TrainingRole | null;
    const city = app.cityId ? await this.prisma.city.findUnique({ where: { id: app.cityId }, select: { name: true } }) : null;
    const vehicle = v
      ? [optionLabel('vehicleCategories', v.vehicleCategory), v.vehicleProvider === 'OWN_VEHICLE' ? v.vehicleRegNumber : 'company-provided'].filter(Boolean).join(' · ')
      : '';
    return {
      module: app.rider.assignedModule,
      holdReason: app.rider.status === 'SUSPENDED' ? (app.rider.suspendReason ?? 'Your account is on hold') : '',
      profile: {
        id: app.rider.riderCode,
        name: p?.fullName ?? user.fullName ?? '',
        role: optionLabel('operationalRoles', t?.operationalRole),
        category: RIDER_OPTIONS.tiers.find((x) => x.value === w?.tier)?.label ?? '',
        fleet: optionLabel('vehicleProviders', v?.vehicleProvider),
        hub: app.rider.hubName ?? '',
        vehicle,
        shift: optionLabel('shifts', w?.shift),
        zone: city?.name ?? '',
        phone: user.phone.replace(/^\+91/, ''),
        email: p?.email ?? user.email ?? '',
        emergencyContact: '',
      },
    };
  }
}
