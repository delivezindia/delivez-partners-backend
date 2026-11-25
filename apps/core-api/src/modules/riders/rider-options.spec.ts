import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { RiderApplication } from '@delivez/db';
import {
  ageOn,
  hyperlocalVehicle,
  isLicenceNo,
  isPlate,
  jobEligible,
  licencesFor,
  normalizeLicence,
  normalizePlate,
  requiredDocuments,
  STEPS,
  suggestedModule,
  toIsoDate,
} from './rider-options';
import { applicableSteps, ineligibleJobs, missingItems } from './rider-registration.service';

const year = new Date().getUTCFullYear();
const future = `${year + 3}-06-30`;
const errs = (step: keyof typeof STEPS, body: unknown): Record<string, string[] | undefined> => {
  const r = STEPS[step].schema.safeParse(body);
  return r.success ? {} : r.error.flatten().fieldErrors;
};
const ok = (step: keyof typeof STEPS, body: unknown) => {
  const r = STEPS[step].schema.safeParse(body);
  assert.ok(r.success, JSON.stringify(r.success ? '' : r.error.flatten()));
  return r.data as Record<string, unknown>;
};

const PERSONAL = { fullName: 'Ravi Kumar', dob: '20/01/1995', pincode: '560034', idType: 'AADHAAR', idLast4: '1234' };
const WORK = {
  tier: 'DELIVEZ_NOW',
  services: ['FOOD_DELIVERY'],
  workingDays: ['MON', 'TUE'],
  shift: 'EVENING',
  workPreference: 'PER_ORDER',
  experienceLevel: 'Y1_3',
  trainingNeeds: 'NONE',
  phoneType: 'ANDROID_11_PLUS',
  navigationApp: 'GOOGLE_MAPS',
  mobileData: 'UNLIMITED',
  permissionConsent: true,
};
const STAT_ALL = { VALID_LICENCE: true, VEHICLE_PAPERS: true, NO_CRIMINAL_RECORD: true, TRANSPORT_NORMS: true };
const OWN_BIKE = {
  declarations: STAT_ALL,
  licenceType: 'MCWG',
  licenceNumber: 'KA01 2019 0001234',
  licenceExpiry: future,
  vehicleProvider: 'OWN_VEHICLE',
  vehicleCategory: 'BIKE',
  vehicleType: 'MOTORCYCLE_SCOOTER',
  vehicleMakeModel: 'Honda Activa 6G',
  vehicleRegNumber: 'ka 51 ab 1234',
  vehicleOwnership: 'OWNED',
  operationalCondition: 'GOOD',
};
const SAFETY = { declarations: { PACKAGE_RULES: true, COD_RESPONSIBILITY: true, CHAIN_OF_CUSTODY: true, FRAGILE_GOODS: true, CONDUCT_POLICY: true } };
const TRAINING = { operationalRole: 'LAST_MILE', completedModules: ['DELIVERY_SOP', 'PICKUP_SOP', 'PACKAGE_HANDLING', 'COD_RULES', 'SAFETY_SOS'] };
const app = (steps: Partial<Record<'personalInfo' | 'workTech' | 'legalVehicle' | 'hyperlocal' | 'safetyCompliance' | 'trainingRole', unknown>>) =>
  ({ personalInfo: null, workTech: null, legalVehicle: null, hyperlocal: null, safetyCompliance: null, trainingRole: null, ...steps }) as unknown as RiderApplication;

describe('rider registration (Delivez Agent app)', () => {
  it('dates: the app’s DD/MM/YYYY and ISO both work; impossible dates do not', () => {
    assert.equal(toIsoDate('20/01/1995'), '1995-01-20');
    assert.equal(toIsoDate('1995-01-20'), '1995-01-20');
    assert.equal(toIsoDate('31/02/2000'), null);
    assert.equal(toIsoDate('2000/01/01'), null);
    assert.equal(ageOn('2008-06-15', '2026-06-14'), 17);
    assert.equal(ageOn('2008-06-15', '2026-06-15'), 18);
  });

  it('personal info: legal name, 18+, pincode, optional email, ID type and last 4', () => {
    const d = ok('personal-info', { ...PERSONAL, fullName: '  Ravi   Kumar ', idLast4: 'ab1c', email: '' });
    assert.equal(d.fullName, 'Ravi Kumar');
    assert.equal(d.dob, '1995-01-20');
    assert.equal(d.idLast4, 'AB1C');
    assert.equal(d.email, null);
    const e = errs('personal-info', { fullName: 'R1', dob: `01/01/${year - 16}`, pincode: '012345', email: 'nope', idType: 'DL', idLast4: '12' });
    assert.deepEqual(Object.keys(e).sort(), ['dob', 'email', 'fullName', 'idLast4', 'idType', 'pincode']);
    assert.match(String(e.dob), /18 years/);
  });

  it('work & tech: services must belong to the chosen tier; permissions consent is required', () => {
    ok('work-tech', WORK);
    assert.match(String(errs('work-tech', { ...WORK, services: ['FOOD_DELIVERY', 'LINEHAUL'] }).services), /Not part of Delivez Now: LINEHAUL/);
    assert.ok(errs('work-tech', { ...WORK, services: [] }).services);
    assert.ok(errs('work-tech', { ...WORK, workingDays: [] }).workingDays);
    assert.ok(errs('work-tech', { ...WORK, permissionConsent: false }).permissionConsent);
    assert.ok(errs('work-tech', { ...WORK, workPreference: 'WEEKEND' }).workPreference);
  });

  it('plates and licence numbers are cleaned up and checked', () => {
    assert.equal(normalizePlate('ka 51 ab-1234'), 'KA51AB1234');
    assert.ok(isPlate('KA51AB1234') && isPlate('22BH1234AA') && !isPlate('KA51'));
    assert.equal(normalizeLicence('KA01 2019-0001234'), 'KA0120190001234');
    assert.ok(isLicenceNo('KA0120190001234') && !isLicenceNo('12345'));
  });

  it('own vehicle: needs type in the category, make, plate, ownership, condition, 4 declarations; licence must cover it', () => {
    const d = ok('legal-vehicle', OWN_BIKE);
    assert.equal(d.vehicleRegNumber, 'KA51AB1234');
    assert.equal(d.licenceNumber, 'KA0120190001234');
    const e = errs('legal-vehicle', { ...OWN_BIKE, vehicleType: null, vehicleMakeModel: '', vehicleRegNumber: 'X', vehicleOwnership: null, operationalCondition: null, declarations: { ...STAT_ALL, VEHICLE_PAPERS: false } });
    assert.deepEqual(Object.keys(e).sort(), ['declarations', 'operationalCondition', 'vehicleMakeModel', 'vehicleOwnership', 'vehicleRegNumber', 'vehicleType']);
    assert.match(String(errs('legal-vehicle', { ...OWN_BIKE, vehicleType: 'CARGO_3W' }).vehicleType), /not in the selected category/);
    assert.match(String(errs('legal-vehicle', { ...OWN_BIKE, licenceType: 'LMV' }).licenceType), /does not cover/);
    assert.match(String(errs('legal-vehicle', { ...OWN_BIKE, licenceExpiry: '01/01/2020' }).licenceExpiry), /expired/);
    assert.deepEqual(licencesFor('TRUCK', 'MEDIUM_HEAVY_TRUCK'), ['HMV']);
  });

  it('company vehicle: only the category; own-vehicle answers are dropped and the vehicle-papers declaration is not asked', () => {
    const { VEHICLE_PAPERS: _skip, ...stat3 } = STAT_ALL;
    const d = ok('legal-vehicle', { ...OWN_BIKE, vehicleProvider: 'COMPANY_PROVIDED', declarations: stat3 });
    assert.equal(d.vehicleRegNumber, null);
    assert.equal(d.vehicleType, null);
    assert.deepEqual(Object.keys(d.declarations as object).sort(), ['NO_CRIMINAL_RECORD', 'TRANSPORT_NORMS', 'VALID_LICENCE']);
    assert.deepEqual(requiredDocuments('COMPANY_PROVIDED'), ['GOV_ID', 'PHOTO', 'PAN', 'BANK_PROOF', 'DRIVING_LICENCE']);
    assert.deepEqual(requiredDocuments('OWN_VEHICLE'), ['GOV_ID', 'PHOTO', 'PAN', 'BANK_PROOF', 'DRIVING_LICENCE', 'VEHICLE_RC', 'VEHICLE_INSURANCE']);
  });

  it('hyperlocal job types follow the app’s vehicle-class table', () => {
    assert.equal(hyperlocalVehicle({ vehicleProvider: 'COMPANY_PROVIDED', vehicleCategory: 'TRUCK' }), 'lcv');
    assert.equal(hyperlocalVehicle({ vehicleProvider: 'OWN_VEHICLE', vehicleCategory: 'BIKE', vehicleType: 'EV_SCOOTER' }), 'bike');
    assert.ok(jobEligible('GROCERY', 'bike'));
    assert.ok(!jobEligible('TYRE_AND_BATTERY', 'bike'));
    assert.ok(jobEligible('DISTRIBUTOR_BEAT', 'miniTruck'));
    assert.ok(!jobEligible('CONSTRUCTION_MATERIALS', 'miniTruck'));
  });

  it('safety: all 5; training: a role and all 5 modules', () => {
    ok('safety-compliance', SAFETY);
    assert.ok(errs('safety-compliance', { declarations: { ...SAFETY.declarations, FRAGILE_GOODS: false } }).declarations);
    ok('training-role', TRAINING);
    assert.ok(errs('training-role', { ...TRAINING, operationalRole: '' }).operationalRole);
    assert.ok(errs('training-role', { ...TRAINING, completedModules: TRAINING.completedModules.slice(1) }).completedModules);
  });

  it('Hyperlocal is asked only with the Hyperlocal service; a company bike cannot take tyre & battery jobs', () => {
    const base = { personalInfo: PERSONAL, workTech: WORK, legalVehicle: OWN_BIKE, safetyCompliance: SAFETY, trainingRole: TRAINING };
    assert.deepEqual(applicableSteps(app(base)), ['personal-info', 'work-tech', 'legal-vehicle', 'safety-compliance', 'training-role']);
    assert.deepEqual(missingItems(app(base), []).steps, []);

    const hlWork = { ...WORK, tier: 'DELIVEZ_BIZ', services: ['HYPERLOCAL'] };
    const companyBike = { ...OWN_BIKE, vehicleProvider: 'COMPANY_PROVIDED', declarations: { VALID_LICENCE: true, NO_CRIMINAL_RECORD: true, TRANSPORT_NORMS: true } };
    const withHl = app({ ...base, workTech: hlWork, legalVehicle: companyBike, hyperlocal: { jobTypes: ['GROCERY', 'TYRE_AND_BATTERY'] } });
    assert.ok(applicableSteps(withHl).includes('hyperlocal'));
    assert.deepEqual(ineligibleJobs(withHl), ['TYRE_AND_BATTERY']);
    const m = missingItems(withHl, []);
    assert.deepEqual(m.steps, ['hyperlocal']);
    assert.match(m.problems[0], /company bike cannot take: Tyre and battery/);
    assert.deepEqual(m.documents, ['GOV_ID', 'PHOTO', 'PAN', 'BANK_PROOF', 'DRIVING_LICENCE']);

    // An own bike may keep the job type; it stays inactive until a fitting vehicle is approved.
    const own = app({ ...base, workTech: hlWork, hyperlocal: { jobTypes: ['GROCERY', 'TYRE_AND_BATTERY'] } });
    assert.deepEqual(missingItems(own, []).steps, []);
  });

  it('a draft saved under the old sign-up is asked again; the suggested module comes from the first service', () => {
    const old = app({ personalInfo: { fullName: 'Ravi', dob: '1995-01-20', pincode: '560034' }, legalVehicle: { vehicleType: 'BIKE' } });
    assert.deepEqual(missingItems(old, []).steps, ['personal-info', 'work-tech', 'legal-vehicle', 'safety-compliance', 'training-role']);
    assert.equal(suggestedModule(['FOOD_DELIVERY']), 'food');
    assert.equal(suggestedModule(['GROCERY_DELIVERY', 'E_COMMERCE']), 'ecommerce');
    assert.equal(suggestedModule([]), null);
  });
});
