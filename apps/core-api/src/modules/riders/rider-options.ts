import { z } from 'zod';
import type { RiderDocumentType } from '@delivez/db';

// Choices and checks for the Delivez Agent app's partner registration (Flutter app, lib/features/authentication).
// Every choice has a stable `value` (what the app sends and the API stores) and the `label` the app shows, taken from
// the app's RegistrationOptions.defaults. The app builds its dropdowns from GET /v1/rider/registration/options.
//
// Flow (same order as the app): personal-info → work-tech → legal-vehicle → hyperlocal (only when the Hyperlocal
// service is chosen) → safety-compliance → documents → training-role → submit.

// eslint-disable-next-line @typescript-eslint/no-empty-object-type
const opt = <V extends string, E extends object = {}>(value: V, label: string, extra?: E) => ({ value, label, ...extra }) as { value: V; label: string } & E;

/** Service → the app module (AgentModule enum name) ops assign by default when they approve. */
const svc = <V extends string>(value: V, label: string, module: string) => opt(value, label, { module });

export const TIERS = [
  {
    value: 'DELIVEZ_BIZ',
    label: 'Delivez Biz',
    subtitle: 'B2B & enterprise categories',
    services: [
      svc('E_COMMERCE', 'E-commerce', 'ecommerce'),
      svc('B2B_LOGISTICS', 'B2B Logistics', 'b2b'),
      svc('QUICK_COMMERCE', 'Quick Commerce', 'quickCommerce'),
      svc('HYPERLOCAL', 'Hyperlocal', 'hyperlocal'),
      svc('COLD_CHAIN', 'Cold Chain', 'coldChain'),
      svc('CRITICAL_SPARE_PARTS', 'Critical Spare Parts', 'criticalParts'),
      svc('DRONE_HYBRID', 'Drone Hybrid', 'droneHybrid'),
      svc('EVENT_EXHIBITION', 'Event & Exhibition', 'eventExhibition'),
      svc('WHITE_GLOVE', 'Fragile & White Glove', 'whiteGlove'),
      svc('HAND_CARRY', 'Hand Carry', 'handCarry'),
      svc('HIGH_VALUE_SECURE', 'High-Value Secure', 'highValue'),
      svc('IT_ASSET', 'IT Asset & Device', 'itAsset'),
      svc('LINEHAUL', 'Linehaul', 'linehaul'),
      svc('MACHINERY_MOVEMENT', 'Machinery Movement', 'machinery'),
      svc('MEDICAL_PHARMA', 'Medical & Pharmaceutical', 'medical'),
      svc('CONFIDENTIAL_DOCUMENT', 'Confidential Document', 'confidential'),
      svc('OFFICE_RELOCATION', 'Office Relocation', 'relocation'),
    ],
  },
  {
    value: 'DELIVEZ_NOW',
    label: 'Delivez Now',
    subtitle: 'Instant & on-demand delivery',
    services: [
      svc('PHARMACY', 'Pharmacy', 'quickCommerce'),
      svc('FOOD_DELIVERY', 'Food Delivery', 'food'),
      svc('GROCERY_DELIVERY', 'Grocery Delivery', 'quickCommerce'),
      svc('LOCAL_BAZAAR', 'Local Bazaar (local shops & markets)', 'localBazaar'),
    ],
  },
  {
    value: 'DELIVEZ_ONE',
    label: 'Delivez One',
    subtitle: 'Personal & concierge drop',
    services: [
      svc('CONFIDENTIAL_DELIVERY', 'Confidential Delivery', 'confidential'),
      svc('COURIER_DELIVERY', 'Courier Delivery', 'personalCourier'),
      svc('LUGGAGE_DELIVERY', 'Luggage Delivery', 'airportLuggage'),
      svc('FORGET_SOMETHING', 'Forget Something Delivery', 'forgetSomething'),
      svc('RETURN_PICKUP', 'Return Pickup Delivery', 'returnPickup'),
    ],
  },
] as const;

/** Every module the app knows (AgentModule enum names). Ops may assign any of them on approval. */
export const AGENT_MODULES = [
  'ecommerce', 'b2b', 'coldChain', 'criticalParts', 'droneHybrid', 'eventExhibition', 'whiteGlove', 'handCarry', 'highValue', 'hyperlocal',
  'itAsset', 'linehaul', 'ftl', 'machinery', 'medical', 'confidential', 'relocation', 'food', 'localBazaar', 'packersMovers', 'quickLocal',
  'quickCommerce', 'personalCourier', 'forgetSomething', 'airportLuggage', 'returnPickup',
] as const;
export type AgentModule = (typeof AGENT_MODULES)[number];

export const VEHICLE_CATEGORIES = [opt('BIKE', 'Bike'), opt('THREE_WHEELER', 'Three-Wheeler'), opt('FOUR_WHEELER', 'Four-Wheeler'), opt('TRUCK', 'Truck')] as const;
export type VehicleCategory = (typeof VEHICLE_CATEGORIES)[number]['value'];

/** Hyperlocal vehicle (the app's HlVehicle) and the job classes it can take (HlVehicleClass ALLOW table). */
type HlVehicle = 'bike' | 'bikeWithCarrier' | 'threeWheeler' | 'miniTruck' | 'lcv';
const HL_CLASS_ALLOWS = {
  bike: ['bike', 'bikeWithCarrier'],
  carrier: ['bikeWithCarrier'],
  cargo3w: ['threeWheeler', 'miniTruck'],
  mini: ['miniTruck'],
  lcv: ['lcv'],
} as const satisfies Record<string, readonly HlVehicle[]>;
type HlClass = keyof typeof HL_CLASS_ALLOWS;
const job = <V extends string>(value: V, label: string, needs: HlClass) => opt(value, label, { needs });

export const RIDER_OPTIONS = {
  idTypes: [opt('AADHAAR', 'Aadhaar Card (UIDAI)'), opt('PAN', 'PAN Card'), opt('VOTER_ID', 'Voter ID'), opt('PASSPORT', 'Passport')],
  tiers: TIERS,
  weekDays: [opt('MON', 'Mon'), opt('TUE', 'Tue'), opt('WED', 'Wed'), opt('THU', 'Thu'), opt('FRI', 'Fri'), opt('SAT', 'Sat'), opt('SUN', 'Sun')],
  shifts: [opt('MORNING', 'Morning (08:00 - 14:00)'), opt('EVENING', 'Evening (14:00 - 20:00)'), opt('NIGHT', 'Night (20:00 - 02:00)'), opt('FLEXIBLE', 'Full-day Flexible')],
  workPreferences: [
    opt('FULL_TIME', 'Full-Time Employee', { description: 'Work full-time, on regular shifts, as a Delivez employee.' }),
    opt('PART_TIME', 'Part-Time Delivery Agent', { description: 'Work part-time, on the days and shifts you are available.' }),
    opt('PER_ORDER', 'Per-Order Earning', {
      description: 'Accept eligible orders when you choose and earn for each order you complete. This is not full-time or part-time employment.',
    }),
  ],
  experienceLevels: [opt('FRESHER', 'Fresh / No prior experience'), opt('Y1_3', '1-3 years experience'), opt('Y3_5', '3-5 years experience'), opt('Y5_PLUS', '5+ years experience')],
  sectors: [opt('GROCERY', 'Grocery'), opt('FOOD', 'Food'), opt('E_COMMERCE', 'E-commerce'), opt('PHARMACY', 'Pharmacy'), opt('ELECTRONICS', 'Electronics'), opt('DOCUMENTS', 'Documents')],
  trainingNeeds: [opt('STANDARD_ORIENTATION', 'Standard orientation required'), opt('NONE', 'None / Experienced'), opt('NAVIGATION_APP', 'Navigation & app training')],
  phoneTypes: [opt('ANDROID_11_PLUS', 'Android smartphone (v11 or above)'), opt('IOS_15_PLUS', 'iPhone (iOS 15+)')],
  navigationApps: [opt('GOOGLE_MAPS', 'Google Maps'), opt('APPLE_MAPS', 'Apple Maps'), opt('WAZE', 'Waze'), opt('MAPMYINDIA', 'MapmyIndia')],
  mobileDataPlans: [opt('UNLIMITED', '4G / 5G Unlimited mobile data'), opt('DAILY_1_5GB', 'Standard daily quota 1.5GB+')],
  statutoryDeclarations: [
    opt('VALID_LICENCE', 'I confirm I hold a valid Indian Driving Licence for the vehicle category specified below.'),
    opt('VEHICLE_PAPERS', 'The vehicle used has valid registration, third-party insurance, and fitness certificate.', { ownVehicleOnly: true }),
    opt('NO_CRIMINAL_RECORD', 'I have no active criminal records, disqualifications, or pending road transport violations.'),
    opt('TRANSPORT_NORMS', 'I agree to comply with the Central Motor Vehicles Rules and State Transport Department norms.'),
  ],
  licenceTypes: [
    opt('MCWG', 'Valid two-wheeler licence (MCWG)'),
    opt('LMV', 'Light Motor Vehicle (LMV)'),
    opt('THREE_WHEELER_COMMERCIAL', 'Three-wheeler commercial licence'),
    opt('HMV', 'Transport / Heavy Motor Vehicle (HMV)'),
  ],
  vehicleProviders: [
    opt('COMPANY_PROVIDED', 'Company-Provided Vehicle', { description: 'Delivez provides the vehicle. It is assigned by the company and checked when you punch in.' }),
    opt('OWN_VEHICLE', 'My Own Vehicle', { description: 'You deliver with your own vehicle. Its details and documents are collected now.' }),
  ],
  vehicleCategories: VEHICLE_CATEGORIES,
  vehicleTypes: [
    opt('MOTORCYCLE_SCOOTER', 'Motorcycle / Scooter', { category: 'BIKE' }),
    opt('EV_SCOOTER', 'Electric Scooter (EV)', { category: 'BIKE' }),
    opt('CARGO_3W', 'Cargo 3-Wheeler', { category: 'THREE_WHEELER' }),
    opt('MINI_VAN_LCV', 'Mini Van / LCV', { category: 'FOUR_WHEELER' }),
    opt('MINI_TRUCK', 'Mini Truck', { category: 'TRUCK' }),
    opt('MEDIUM_HEAVY_TRUCK', 'Medium / Heavy Truck', { category: 'TRUCK' }),
  ],
  ownershipTypes: [opt('OWNED', 'Owned / Self'), opt('LEASED', 'Leased / Financed'), opt('FAMILY', 'Family member / Relative')],
  vehicleConditions: [opt('EXCELLENT', 'Excellent condition'), opt('GOOD', 'Good condition'), opt('FAIR', 'Fair condition')],
  hyperlocalJobTypes: [
    job('BATCH', 'Batch', 'bike'),
    job('PHARMACY', 'Pharmacy', 'bike'),
    job('GROCERY', 'Grocery', 'bike'),
    job('DEVICE_PICKUP', 'Device pickup', 'bike'),
    job('TYRE_AND_BATTERY', 'Tyre and battery', 'carrier'),
    job('REVERSE_PICKUP', 'Reverse pickup', 'bike'),
    job('DOCUMENTS', 'Documents', 'bike'),
    job('AUTOMOBILE_SPARE_PARTS', 'Automobile spare parts', 'bike'),
    job('EXCHANGE_DELIVERY', 'Exchange delivery', 'bike'),
    job('BULK_LOCAL_DELIVERY', 'Bulk local delivery', 'carrier'),
    job('ON_DEMAND_PICKUP', 'On-demand pickup', 'bike'),
    job('DISTRIBUTOR_BEAT', 'Distributor beat', 'cargo3w'),
    job('FLEET_RENTAL_DUTY', 'Fleet rental duty', 'mini'),
    job('CONSTRUCTION_MATERIALS', 'Construction materials', 'lcv'),
    job('QUICK_COMMERCE', 'Quick commerce', 'bike'),
  ],
  safetyDeclarations: [
    opt('PACKAGE_RULES', 'Package handling & sealing rules (§12)', { description: 'Never open, tamper, or inspect contents of sealed customer parcels under any circumstances.' }),
    opt('COD_RESPONSIBILITY', 'COD cash collection & reconciliation', {
      description: 'Collect exact cash amounts on COD deliveries and remit to fleet collection hub within the designated shift window.',
    }),
    opt('CHAIN_OF_CUSTODY', 'Chain-of-custody & proof of delivery', {
      description: 'Verify OTP / signature from recipient before handing over parcels and photograph package at delivery doorstep.',
    }),
    opt('FRAGILE_GOODS', 'Fragile, temperature-sensitive & hazardous goods', {
      description: 'Follow strict orientation marks, maintain temperature bags for perishable orders, and report damage immediately.',
    }),
    opt('CONDUCT_POLICY', 'Safety, road conduct & privacy policy (Master Fleet Agreement v4.2)', {
      description: 'Adhere to helmet and speed safety guidelines, professional customer demeanor, and zero tolerance for harassment.',
    }),
  ],
  operationalRoles: [
    opt('LAST_MILE', 'Delivery partner - last-mile', { description: 'Direct parcel delivery, e-commerce, food and enterprise drops' }),
    opt('HUB_ASSOCIATE', 'Hub associate', { description: 'In-hub sorting, manifest scan, consignment packaging' }),
  ],
  trainingModules: [
    opt('DELIVERY_SOP', 'Delivery SOP: arrival, verification, OTP, COD note counting, POD'),
    opt('PICKUP_SOP', 'Pickup & reverse-pickup SOP: inspection, measurement, handover OTP, label, bag'),
    opt('PACKAGE_HANDLING', 'Package handling and custody'),
    opt('COD_RULES', 'COD and customer verification rules'),
    opt('SAFETY_SOS', 'Safety checklist and SOS'),
  ],
  /** `appId` is the document id the app uses (DocumentRequirement.id). */
  documentTypes: [
    opt('GOV_ID', 'Government ID', { appId: 'gov_id', subtitle: 'Aadhaar / passport / voter ID', mandatory: true }),
    opt('PHOTO', 'Passport photo', { appId: 'photo', subtitle: 'Clear self-portrait against white background', mandatory: true }),
    opt('PAN', 'PAN card', { appId: 'pan', subtitle: 'Permanent Account Number card', mandatory: true }),
    opt('BANK_PROOF', 'Bank proof', { appId: 'bank', subtitle: 'Cancelled cheque or passbook', mandatory: true }),
    opt('DRIVING_LICENCE', 'Driving licence', { appId: 'dl', subtitle: 'Valid non-expired commercial or LMV', mandatory: true }),
    opt('VEHICLE_RC', 'Vehicle registration certificate', { appId: 'rc', subtitle: 'RC front and rear scan', mandatory: true, ownVehicleOnly: true }),
    opt('VEHICLE_INSURANCE', 'Vehicle insurance', { appId: 'insurance', subtitle: 'Active comprehensive or third party', mandatory: true, ownVehicleOnly: true }),
    opt('ADDRESS_PROOF', 'Address proof', { appId: 'address', subtitle: 'Electricity bill, rent agreement, or landline bill', mandatory: false }),
  ],
} as const;

type O = typeof RIDER_OPTIONS;
type ListKey = { [K in keyof O]: O[K] extends readonly { value: string }[] ? K : never }[keyof O];
type Values<K extends ListKey> = O[K][number]['value'];
const valuesOf = <K extends ListKey>(k: K) => RIDER_OPTIONS[k].map((o) => o.value) as unknown as [Values<K>, ...Values<K>[]];
const oneOf = <K extends ListKey>(k: K, message: string) => z.enum(valuesOf(k), { errorMap: () => ({ message }) });
const label = <K extends ListKey>(k: K, v: string | null | undefined) => (RIDER_OPTIONS[k] as readonly { value: string; label: string }[]).find((o) => o.value === v)?.label ?? '';
export const optionLabel = label;

export type DocType = Values<'documentTypes'>;
export type LicenceType = Values<'licenceTypes'>;
export type VehicleType = Values<'vehicleTypes'>;
export type JobType = Values<'hyperlocalJobTypes'>;
export type ServiceCode = (typeof TIERS)[number]['services'][number]['value'];

export const DOC_TYPES = valuesOf('documentTypes');
export const DOC_APP_ID = Object.fromEntries(RIDER_OPTIONS.documentTypes.map((d) => [d.value, d.appId])) as Record<DocType, string>;

// ───────── rules shared by the steps, the submit check and ops ─────────

/** Licence categories that cover a vehicle. A medium / heavy truck needs an HMV licence. */
export function licencesFor(category: VehicleCategory, vehicleType?: VehicleType | null): LicenceType[] {
  if (vehicleType === 'MEDIUM_HEAVY_TRUCK') return ['HMV'];
  return { BIKE: ['MCWG'], THREE_WHEELER: ['THREE_WHEELER_COMMERCIAL', 'LMV', 'HMV'], FOUR_WHEELER: ['LMV', 'HMV'], TRUCK: ['LMV', 'HMV'] }[category] as LicenceType[];
}

/** The Hyperlocal vehicle the rider will use (the app's vehicleFromCategory / vehicleFromLegalType). */
export function hyperlocalVehicle(v: { vehicleProvider: string; vehicleCategory: VehicleCategory; vehicleType?: string | null }): HlVehicle {
  if (v.vehicleProvider === 'COMPANY_PROVIDED') return ({ BIKE: 'bike', THREE_WHEELER: 'threeWheeler', FOUR_WHEELER: 'miniTruck', TRUCK: 'lcv' } as const)[v.vehicleCategory];
  const t = v.vehicleType ?? '';
  if (t === 'CARGO_3W') return 'threeWheeler';
  if (t === 'MINI_VAN_LCV' || t === 'MINI_TRUCK' || t === 'MEDIUM_HEAVY_TRUCK') return 'miniTruck';
  return 'bike';
}
export function jobEligible(job: JobType, vehicle: HlVehicle) {
  const needs = RIDER_OPTIONS.hyperlocalJobTypes.find((j) => j.value === job)!.needs as HlClass;
  return (HL_CLASS_ALLOWS[needs] as readonly HlVehicle[]).includes(vehicle);
}

/** Files ops need before an application can be sent. RC and insurance only for the rider's own vehicle. */
export function requiredDocuments(vehicleProvider: string | null | undefined): DocType[] {
  return RIDER_OPTIONS.documentTypes.filter((d) => d.mandatory && (!('ownVehicleOnly' in d) || vehicleProvider === 'OWN_VEHICLE')).map((d) => d.value);
}

/** The module ops assign by default: the module of the first chosen service. */
export function suggestedModule(services: readonly string[] | undefined): AgentModule | null {
  for (const t of TIERS) for (const s of t.services) if (services?.includes(s.value)) return s.module as AgentModule;
  return null;
}

// ───────── field formats ─────────

const todayIst = () => new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
export function ageOn(dob: string, today = todayIst()) {
  const [y, m, d] = dob.split('-').map(Number);
  const [ty, tm, td] = today.split('-').map(Number);
  return ty - y - (tm < m || (tm === m && td < d) ? 1 : 0);
}

/** Accepts YYYY-MM-DD or the app's DD/MM/YYYY; stores YYYY-MM-DD. Rejects dates that do not exist (31/02). */
export function toIsoDate(s: string): string | null {
  const t = s.trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(t) ?? (/^(\d{2})\/(\d{2})\/(\d{4})$/.exec(t) && [t, t.slice(6), t.slice(3, 5), t.slice(0, 2)]);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return `${m[1]}-${m[2]}-${m[3]}`;
}
const date = (message: string) =>
  z.string({ errorMap: () => ({ message }) }).transform((s, ctx) => {
    const iso = toIsoDate(s);
    if (!iso) ctx.addIssue({ code: z.ZodIssueCode.custom, message });
    return iso ?? '';
  });

/** "ka 51 ab 1234" → "KA51AB1234"; Bharat series "22 BH 1234 AA" → "22BH1234AA". */
export const normalizePlate = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '');
export const isPlate = (s: string) => /^[A-Z]{2}\d{1,2}[A-Z]{0,3}\d{4}$/.test(s) || /^\d{2}BH\d{4}[A-Z]{1,2}$/.test(s);
export const normalizeLicence = (s: string) => s.toUpperCase().replace(/[\s/-]/g, '');
export const isLicenceNo = (s: string) => /^[A-Z]{2}\d{2}[0-9A-Z]{9,13}$/.test(s);

const unique = <T extends z.ZodTypeAny>(item: T) => z.array(item).transform((a) => [...new Set(a)] as z.infer<T>[]);
const allAccepted = <K extends 'statutoryDeclarations' | 'safetyDeclarations'>(k: K, keys: string[], message: string) =>
  z
    .record(z.boolean(), { errorMap: () => ({ message }) })
    .refine((r) => keys.every((key) => r[key] === true), message)
    .transform(() => Object.fromEntries(keys.map((key) => [key, true])) as Record<Values<K>, true>);

// ───────── steps ─────────

const personalInfo = z.object({
  fullName: z
    .string({ errorMap: () => ({ message: 'Enter your full legal name.' }) })
    .trim()
    .transform((s) => s.replace(/\s+/g, ' '))
    .pipe(z.string().regex(/^[A-Za-z][A-Za-z .'-]{2,79}$/, 'Enter your name as on your government ID.')),
  dob: date('Select your date of birth.')
    .refine((d) => !d || ageOn(d) >= 18, 'You must be at least 18 years old.')
    .refine((d) => !d || ageOn(d) <= 70, 'Check your date of birth.'),
  pincode: z.string({ errorMap: () => ({ message: 'Enter your service area pincode.' }) }).trim().regex(/^[1-9]\d{5}$/, 'Enter a valid 6-digit pincode.'),
  email: z
    .string()
    .trim()
    .toLowerCase()
    .max(120)
    .optional()
    .nullable()
    .transform((s) => s || null)
    .refine((s) => !s || z.string().email().safeParse(s).success, 'Enter a valid email address.'),
  idType: oneOf('idTypes', 'Choose your identity document.'),
  idLast4: z.string({ errorMap: () => ({ message: 'Enter the last 4 characters of the ID.' }) }).trim().toUpperCase().regex(/^[A-Z0-9]{4}$/, 'Enter exactly 4 letters or digits.'),
});

const ALL_SERVICES = TIERS.flatMap((t) => t.services.map((s) => s.value));
const workTech = z
  .object({
    tier: z.enum(TIERS.map((t) => t.value) as unknown as ['DELIVEZ_BIZ'], { errorMap: () => ({ message: 'Select your partnership tier.' }) }),
    services: unique(z.enum(ALL_SERVICES as unknown as [ServiceCode], { errorMap: () => ({ message: 'Unknown service.' }) })).refine((a) => a.length > 0, 'Select at least one service.'),
    workingDays: unique(oneOf('weekDays', 'Unknown day.')).refine((a) => a.length > 0, 'Select your working days.'),
    shift: oneOf('shifts', 'Select your preferred shift.'),
    workPreference: oneOf('workPreferences', 'Choose how you would like to work with Delivez.'),
    experienceLevel: oneOf('experienceLevels', 'Select your experience.'),
    previousPlatforms: z.string().trim().max(200).optional().nullable().transform((s) => s || null),
    sectors: unique(oneOf('sectors', 'Unknown sector.')).default([]),
    trainingNeeds: oneOf('trainingNeeds', 'Select your training needs.'),
    phoneType: oneOf('phoneTypes', 'Select your phone.'),
    navigationApp: oneOf('navigationApps', 'Select your navigation app.'),
    mobileData: oneOf('mobileDataPlans', 'Select your mobile data plan.'),
    permissionConsent: z.literal(true, { errorMap: () => ({ message: 'Allow location, camera and notifications to work with Delivez.' }) }),
  })
  .superRefine((v, ctx) => {
    const tier = TIERS.find((t) => t.value === v.tier);
    const bad = v.services.filter((s) => !tier?.services.some((x) => x.value === s));
    if (tier && bad.length) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['services'], message: `Not part of ${tier.label}: ${bad.join(', ')}` });
  });

const legalVehicle = z
  .object({
    declarations: z.record(z.boolean()).default({}),
    licenceType: oneOf('licenceTypes', 'Select your licence category.'),
    licenceNumber: z.string({ errorMap: () => ({ message: 'Enter your driving licence number.' }) }).transform(normalizeLicence).pipe(z.string().refine(isLicenceNo, 'Enter the number as on your licence.')),
    licenceExpiry: date('Select the licence validity date.').refine((d) => !d || d >= todayIst(), 'This licence has expired.'),
    vehicleProvider: oneOf('vehicleProviders', 'Choose who will provide your vehicle.'),
    vehicleCategory: oneOf('vehicleCategories', 'Select the vehicle category.'),
    vehicleType: oneOf('vehicleTypes', 'Select your vehicle type.').optional().nullable(),
    vehicleMakeModel: z.string().trim().max(80).optional().nullable(),
    vehicleRegNumber: z.string().transform(normalizePlate).optional().nullable(),
    vehicleOwnership: oneOf('ownershipTypes', 'Select the vehicle ownership.').optional().nullable(),
    operationalCondition: oneOf('vehicleConditions', 'Select the vehicle condition.').optional().nullable(),
  })
  .superRefine((v, ctx) => {
    const bad = (path: string, message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, path: [path], message });
    const own = v.vehicleProvider === 'OWN_VEHICLE';
    const needed = RIDER_OPTIONS.statutoryDeclarations.filter((d) => own || !('ownVehicleOnly' in d)).map((d) => d.value);
    if (!needed.every((k) => v.declarations[k] === true)) bad('declarations', `Please accept all ${needed.length} statutory declarations to proceed.`);
    if (own) {
      const type = RIDER_OPTIONS.vehicleTypes.find((t) => t.value === v.vehicleType);
      if (!type) bad('vehicleType', 'Select your vehicle type.');
      else if (type.category !== v.vehicleCategory) bad('vehicleType', 'This vehicle type is not in the selected category.');
      if (!v.vehicleMakeModel || v.vehicleMakeModel.length < 2) bad('vehicleMakeModel', 'Enter the make and model.');
      if (!v.vehicleRegNumber || !isPlate(v.vehicleRegNumber)) bad('vehicleRegNumber', 'Enter the registration as on the RC, e.g. KA 51 AB 1234.');
      if (!v.vehicleOwnership) bad('vehicleOwnership', 'Select the vehicle ownership.');
      if (!v.operationalCondition) bad('operationalCondition', 'Select the vehicle condition.');
    }
    if (!licencesFor(v.vehicleCategory, own ? v.vehicleType : null).includes(v.licenceType)) bad('licenceType', 'This licence category does not cover the selected vehicle.');
  })
  // A company vehicle carries none of the rider's own-vehicle answers (the app's clearOwnVehicleDetails).
  .transform((v) => {
    const own = v.vehicleProvider === 'OWN_VEHICLE';
    const keys = RIDER_OPTIONS.statutoryDeclarations.filter((d) => own || !('ownVehicleOnly' in d)).map((d) => d.value);
    const declarations = Object.fromEntries(keys.map((k) => [k, true]));
    return own
      ? { ...v, declarations }
      : { ...v, declarations, vehicleType: null, vehicleMakeModel: null, vehicleRegNumber: null, vehicleOwnership: null, operationalCondition: null };
  });

const hyperlocal = z.object({
  jobTypes: unique(oneOf('hyperlocalJobTypes', 'Unknown job type.')).refine((a) => a.length > 0, 'Select at least one Hyperlocal job type.'),
});

const SAFETY_KEYS = RIDER_OPTIONS.safetyDeclarations.map((d) => d.value);
const safetyCompliance = z.object({
  declarations: allAccepted('safetyDeclarations', SAFETY_KEYS, `Please accept all ${SAFETY_KEYS.length} safety declarations to complete this step.`),
});

const MODULES = RIDER_OPTIONS.trainingModules.map((m) => m.value);
const trainingRole = z.object({
  operationalRole: oneOf('operationalRoles', 'Select your operational role to proceed.'),
  completedModules: unique(oneOf('trainingModules', 'Unknown training module.')).refine(
    (a) => MODULES.every((m) => a.includes(m)),
    `Please complete all ${MODULES.length} training modules to proceed.`,
  ),
});

/** URL step name → body schema and the application column it is saved in. Same order as the app. */
export const STEPS = {
  'personal-info': { schema: personalInfo, field: 'personalInfo', title: 'Personal information' },
  'work-tech': { schema: workTech, field: 'workTech', title: 'Services, availability, experience and technology' },
  'legal-vehicle': { schema: legalVehicle, field: 'legalVehicle', title: 'Legal & vehicle details' },
  hyperlocal: { schema: hyperlocal, field: 'hyperlocal', title: 'Hyperlocal job types' },
  'safety-compliance': { schema: safetyCompliance, field: 'safetyCompliance', title: 'Safety & compliance' },
  'training-role': { schema: trainingRole, field: 'trainingRole', title: 'Training & role' },
} as const;
export type StepName = keyof typeof STEPS;
export const STEP_NAMES = Object.keys(STEPS) as StepName[];
export type StepField = (typeof STEPS)[StepName]['field'];

export type PersonalInfo = z.infer<typeof personalInfo>;
export type WorkTech = z.infer<typeof workTech>;
export type LegalVehicle = z.infer<typeof legalVehicle>;
export type TrainingRole = z.infer<typeof trainingRole>;
