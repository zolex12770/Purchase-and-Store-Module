import { describe, it, expect } from 'vitest';
import {
  gstinProblem, gstinCheckCharacter, normalizeGstin, readPortalDetails, NOTHING_READABLE, toInputDate, formatAddress, statusTone,
  overlayFetched, goodsLines, LOOKUP_ERROR_TITLES, NOT_PROVIDED, providerBadge, PROVIDER_SETUP_LINES, jurisdictionOfficeChanged, type ProviderInfo,
} from './gstin';

describe('GSTIN format check on the screen', () => {
  it('accepts a well-formed GSTIN and a special registration (UIN)', () => {
    expect(gstinProblem('27AAPFU0939F1ZV')).toBeNull();
    expect(gstinProblem(' 27aapfu0939f1zv ')).toBeNull();
    expect(gstinProblem('0717UNO00157UNO')).toBeNull();
    expect(gstinCheckCharacter('27AAPFU0939F1Z')).toBe('V');
  });

  it('says what is wrong', () => {
    expect(gstinProblem('')).toMatch(/Type the 15-character/);
    expect(gstinProblem('27AAPFU0939F1Z')).toMatch(/this one has 14/);
    expect(gstinProblem('27AAPFU0939F1Z#')).toMatch(/only letters and digits/);
    expect(gstinProblem('41AAPFU0939F1ZV')).toMatch(/not a GST state code/);
    expect(gstinProblem('27AAPFU0939F1ZW')).toMatch(/mistyped/);
  });

  it('normalises spaces and case', () => {
    expect(normalizeGstin('27 aapfu 0939 f1zv')).toBe('27AAPFU0939F1ZV');
  });
});

describe('reading details copied from the GST portal', () => {
  const portal = JSON.stringify({
    gstin: '27AAPFU0939F1ZV', lgnm: 'ACME ELECTRICALS PRIVATE LIMITED', tradeNam: 'ACME', sts: 'Active', dty: 'Regular',
    rgdt: '01/07/2017', ctb: 'Private Limited Company', cxdt: '', nba: ['Factory / Manufacturing', 'Wholesale Business'],
    stj: 'State - Maharashtra,Division - Pune Division III,Range - Range II,Unit - Ghatak 12',
    ctj: 'State - CBIC,Zone - Pune,Commissionerate - Pune-I,Division - Division IV,Range - Range I',
    pradr: { addr: { bno: 'Plot 45', bnm: 'Acme House', flno: '', st: 'MIDC Road', loc: 'Bhosari', dst: 'Pune', stcd: 'Maharashtra', pncd: '411026' } },
    adadr: [{ addr: { bno: 'Unit 2', st: 'Sector 10', loc: 'Chakan', dst: 'Pune', stcd: 'Maharashtra', pncd: '410501' } }],
  });

  it('fills only what the portal gave, with dates as dates', () => {
    const { fields, missing } = readPortalDetails(portal);
    expect(fields).toMatchObject({
      legalName: 'ACME ELECTRICALS PRIVATE LIMITED', tradeName: 'ACME', status: 'ACTIVE', taxpayerType: 'Regular',
      registrationDate: '2017-07-01', constitutionOfBusiness: 'Private Limited Company',
      natureOfBusiness: ['Factory / Manufacturing', 'Wholesale Business'],
      stateJurisdiction: { state: 'Maharashtra', division: 'Pune Division III', range: 'Range II', unitGhatak: 'Ghatak 12' },
      centralJurisdiction: { authority: 'CBIC', zone: 'Pune', commissionerate: 'Pune-I', division: 'Division IV', range: 'Range I' },
      principalAddress: { building: 'Plot 45, Acme House', street: 'MIDC Road', locality: 'Bhosari', district: 'Pune', state: 'Maharashtra', pincode: '411026' },
    });
    expect(fields.additionalAddresses).toHaveLength(1);
    // A blank cancellation date on an active record: "not cancelled" (it clears the form's date).
    expect(fields.cancellationDate).toBe('');
    // Not in the pasted data, so listed as missing and never filled with a guess.
    expect(missing).toEqual(expect.arrayContaining(['Aadhaar Authenticated', 'e-KYC Verified']));
    expect(missing).not.toContain('Cancellation Date');
    expect(fields.aadhaarAuthenticated).toBeUndefined();
  });

  it('never turns an unstated Aadhaar or e-KYC answer into No, and leaves an unknown status blank', () => {
    const { fields } = readPortalDetails(JSON.stringify({ lgnm: 'X', sts: 'Under review', adhrVFlag: 'Not Applicable', ekycVFlag: 'No' }));
    expect(fields.status).toBeUndefined();
    expect(fields.aadhaarAuthenticated).toBeUndefined();
    expect(fields.ekycVerified).toBe('NO');
  });

  it('refuses text that is not JSON', () => {
    expect(() => readPortalDetails('Legal Name: ACME')).toThrow();
  });

  it('refuses JSON with no usable detail, so a paste never stands for a portal check that read nothing', () => {
    // A website's own wrapper (ClearTax's search page answers { taxpayerInfo: {...} }) is not read.
    expect(() => readPortalDetails(JSON.stringify({ taxpayerInfo: { gstin: '29AAFCD5862R1ZR', lgnm: 'DEFMACRO SOFTWARE PRIVATE LIMITED' } }))).toThrow(NOTHING_READABLE);
    expect(() => readPortalDetails(JSON.stringify({ gstin: '29AAFCD5862R1ZR' }))).toThrow(NOTHING_READABLE);
    expect(() => readPortalDetails(JSON.stringify({ lgnm: 'NA', tradeNam: 'NA', ctb: '-', nba: ['NA'] }))).toThrow(NOTHING_READABLE);
    expect(() => readPortalDetails(JSON.stringify({ data: { error: { error_cd: 'FO8000', message: 'No records found' } } }))).toThrow(NOTHING_READABLE);
    // One detail with a value is enough; "none" values, placeholders or an unknown status alone are not.
    expect(readPortalDetails(JSON.stringify({ lgnm: 'X' })).fields.legalName).toBe('X');
    expect(() => readPortalDetails(JSON.stringify({ sts: 'Under review' }))).toThrow(NOTHING_READABLE);
    expect(() => readPortalDetails(JSON.stringify({ tradeNam: '', cxdt: 'NA', adadr: [] }))).toThrow(NOTHING_READABLE);
    expect(() => readPortalDetails(JSON.stringify({ lgnm: 'NA', sts: 'NA', cxdt: 'NA', canclDt: '-' }))).toThrow(NOTHING_READABLE);
    // Another JSON's "status" is not a registration status.
    expect(() => readPortalDetails(JSON.stringify({ status: 'error', message: 'Invalid GSTIN' }))).toThrow(NOTHING_READABLE);
    expect(() => readPortalDetails(JSON.stringify({ status: 'active', message: 'ok' }))).toThrow(NOTHING_READABLE);
    expect(() => readPortalDetails(JSON.stringify({ timestamp: 1, status: 500, error: 'Internal Server Error' }))).toThrow(NOTHING_READABLE);
    expect(() => readPortalDetails(JSON.stringify({ data: { status: 'failed' } }))).toThrow(NOTHING_READABLE);
    // The register's own record keeps its camelCase status, and an empty value beside a real one still says "none".
    expect(readPortalDetails(JSON.stringify({ legalName: 'X', status: 'SUSPENDED' })).fields.status).toBe('SUSPENDED');
    expect(readPortalDetails(JSON.stringify({ lgnm: 'X', tradeNam: '' })).fields.tradeName).toBe('');
    expect(readPortalDetails(JSON.stringify({ lgnm: 'X', sts: 'Under review' })).unknownStatus).toBe('Under review');
  });
});

describe('helpers', () => {
  it('reads dates and refuses impossible ones', () => {
    expect(toInputDate('01/07/2017')).toBe('2017-07-01');
    expect(toInputDate('2017-07-01T00:00:00.000Z')).toBe('2017-07-01');
    expect(toInputDate('31/02/2026')).toBe('');
    expect(toInputDate(null)).toBe('');
  });

  it('formats an address and a status', () => {
    expect(formatAddress({ building: 'Plot 45', city: 'Pune', pincode: '411026' })).toBe('Plot 45, Pune, 411026');
    expect(formatAddress({ fullAddress: 'Full', city: 'Pune' })).toBe('Full');
    expect(formatAddress(null)).toBe('');
    expect(statusTone('ACTIVE')).toBe('success');
    expect(statusTone('CANCELLED')).toBe('danger');
    expect(statusTone('PROVISIONAL')).toBe('neutral');
  });
});

describe("a provider's answer on the screen", () => {
  const saved = {
    legalName: 'OLD NAME', status: 'CANCELLED', cancellationDate: '2024-01-31', coreBusinessActivity: 'Service Provider and Others',
    goodsAndServices: [{ hsn: '8536', description: 'Electrical switches' }], aadhaarAuthenticated: 'YES',
    stateJurisdiction: { state: 'Gujarat', division: 'Typed division' }, principalAddress: { fullAddress: 'Typed address' },
  };

  it('lays what the source returned over the saved record and keeps what it did not return', () => {
    const merged = overlayFetched(saved, {
      legalName: 'ZYDUS INFRASTRUCTURE PRIVATE LIMITED', status: 'ACTIVE', statusText: 'Active', cancellationDate: null,
      stateJurisdiction: { text: 'Ghatak 5 (Ahmedabad)', code: 'GJ005' }, principalAddress: { street: 'Sarkhej Bavla N H 8A', pincode: '382213' },
    }, ['legalName', 'status', 'statusText', 'cancellationDate', 'stateJurisdiction', 'principalAddress']);
    expect(merged).toEqual({
      legalName: 'ZYDUS INFRASTRUCTURE PRIVATE LIMITED', status: 'ACTIVE',
      cancellationDate: null,                                  // returned empty: cleared
      coreBusinessActivity: 'Service Provider and Others',     // not returned: kept
      goodsAndServices: [{ hsn: '8536', description: 'Electrical switches' }], aadhaarAuthenticated: 'YES',
      stateJurisdiction: { state: 'Gujarat', division: 'Typed division', text: 'Ghatak 5 (Ahmedabad)', code: 'GJ005' },
      principalAddress: { street: 'Sarkhej Bavla N H 8A', pincode: '382213' }, // one whole address
    });
    expect(merged).not.toHaveProperty('statusText');
  });

  it('writes HSN/SAC rows as lines the server reads back, and names every failure', () => {
    expect(goodsLines([{ hsn: '8536', description: 'Electrical switches' }, { hsn: '', description: 'Repairs' }, { hsn: '9983', description: '' }]))
      .toBe('8536 - Electrical switches\nRepairs\n9983');
    for (const code of ['TIMEOUT', 'RATE_LIMITED', 'SOURCE_UNAVAILABLE', 'INCOMPLETE_RESPONSE', 'AUTH_FAILED', 'MISMATCHED_RESPONSE', 'INVALID_REQUEST', 'PROVIDER_MISCONFIGURED'] as const) {
      expect(LOOKUP_ERROR_TITLES[code]).toBeTruthy();
    }
    expect(NOT_PROVIDED).toBe('Not provided by source');
  });
});

describe('connecting a GSTIN data provider', () => {
  const base: ProviderInfo = {
    connected: false, provider: 'OFFICIAL_PORTAL', providerName: 'Official GST portal (checked by a person)', chosen: null,
    environment: null, missing: ['GST_API_PROVIDER'], note: null, isAdmin: false, settingsFile: null, restartNeeded: false,
  };

  it('says plainly whether automatic lookup is connected, and flags test keys', () => {
    // While the status is loading the badge says so; it never claims "Not Connected" before the server answers.
    expect(providerBadge(undefined)).toEqual({ tone: 'neutral', label: 'Checking…' });
    expect(providerBadge({ ...base })).toEqual({ tone: 'neutral', label: 'Not Connected' });
    expect(providerBadge({ ...base, connected: true, provider: 'SANDBOX', providerName: 'Sandbox GST API', environment: 'LIVE', missing: [] }))
      .toEqual({ tone: 'success', label: 'Connected · Sandbox GST API' });
    expect(providerBadge({ ...base, connected: true, providerName: 'Sandbox GST API', environment: 'TEST', missing: [] }).label).toMatch(/\(Test Keys\)/);
    expect(providerBadge({ ...base, verificationState: 'CONNECTION_ERROR' })).toEqual({ tone: 'danger', label: 'Connection Error' });
  });

  it('shows administrators the exact setting names with placeholders, never a value', () => {
    expect(PROVIDER_SETUP_LINES.CLEARTAX.map((l) => l.split('=')[0])).toEqual(['GST_API_PROVIDER', 'CLEARTAX_TAXABLE_ENTITY_ID', 'CLEARTAX_CLIENT_SECRET']);
    expect(PROVIDER_SETUP_LINES.SANDBOX.map((l) => l.split('=')[0])).toEqual(['GST_API_PROVIDER', 'SANDBOX_API_KEY', 'SANDBOX_API_SECRET']);
    for (const line of [...PROVIDER_SETUP_LINES.CLEARTAX, ...PROVIDER_SETUP_LINES.SANDBOX].filter((l) => !l.startsWith('GST_API_PROVIDER'))) {
      expect(line).toMatch(/=<[^>]+>$/); // a placeholder in angle brackets
    }
  });
});

describe('review fixes: the review form after a fetch', () => {
  it('a status word the register does not know empties the status, so the old saved one is never kept by mistake', () => {
    const merged = overlayFetched({ status: 'ACTIVE', cancellationDate: null as string | null },
      { statusText: 'Under Review', cancellationDate: '2023-06-26' }, ['statusText', 'cancellationDate']);
    expect(merged).toEqual({ status: '', cancellationDate: '2023-06-26' });
    const known = overlayFetched({ status: 'ACTIVE' }, { statusText: 'Cancelled suo-moto', status: 'CANCELLED' }, ['statusText', 'status']);
    expect(known).toEqual({ status: 'CANCELLED' });
  });

  it('a returned jurisdiction replaces a saved one only when it is known to be another office', () => {
    expect(jurisdictionOfficeChanged({ division: 'Typed' }, { text: 'Ghatak 5 (Ahmedabad)', code: 'GJ005' })).toBe(false); // typed by hand: kept
    expect(jurisdictionOfficeChanged({ text: 'Ghatak 5 (Ahmedabad)', code: 'GJ005', division: 'Typed' }, { text: 'Ghatak 5 (Ahmedabad)', code: 'GJ005' })).toBe(false);
    expect(jurisdictionOfficeChanged({ text: 'Ghatak 5 (Ahmedabad)', code: 'GJ005', division: 'Typed' }, { text: 'Ghatak 24 (Gan)', code: 'GJ024' })).toBe(true);
    const same = overlayFetched({ stateJurisdiction: { text: 'Ghatak 5 (Ahmedabad)', code: 'GJ005', division: 'Typed' } },
      { stateJurisdiction: { text: 'Ghatak 5 (Ahmedabad)', code: 'GJ005' } }, ['stateJurisdiction']);
    expect(same.stateJurisdiction).toEqual({ text: 'Ghatak 5 (Ahmedabad)', code: 'GJ005', division: 'Typed' });
    const moved = overlayFetched({ stateJurisdiction: { text: 'Ghatak 5 (Ahmedabad)', code: 'GJ005', division: 'Typed' } },
      { stateJurisdiction: { text: 'Ghatak 24 (Gan)', code: 'GJ024' } }, ['stateJurisdiction']);
    expect(moved.stateJurisdiction).toEqual({ text: 'Ghatak 24 (Gan)', code: 'GJ024' });
  });
});

describe('second review: the screen reads as the server does', () => {
  it('a text or a code on one side only says nothing about the office', () => {
    expect(jurisdictionOfficeChanged({ text: 'Ghatak 5 (Ahmedabad)', division: 'Div IV' }, { text: 'Ghatak 5 (Ahmedabad)', code: 'GJ005' })).toBe(false);
    expect(jurisdictionOfficeChanged({ text: 'Ghatak 5 (Ahmedabad)', code: 'GJ005', division: 'Typed' }, { text: 'Ghatak 5 (Ahmedabad)' })).toBe(false);
    expect(jurisdictionOfficeChanged({ code: 'GJ005' }, { code: 'GJ024' })).toBe(true);
    expect(jurisdictionOfficeChanged({ text: 'Ghatak 5 (Ahmedabad)' }, { text: 'Ghatak 24 (Gan)' })).toBe(true);
    // The same office worded differently (the portal's labelled text, a provider's short one): the codes decide.
    expect(jurisdictionOfficeChanged({ text: 'State - Gujarat,Unit - Ghatak 5 (Ahmedabad)', code: 'GJ005', state: 'Gujarat' }, { text: 'Ghatak 5 (Ahmedabad)', code: 'GJ005' })).toBe(false);
    expect(jurisdictionOfficeChanged({ text: 'Ghatak 5 (Ahmedabad)', code: 'GJ005' }, { text: 'Ghatak 5 (Ahmedabad)', code: 'GJ024' })).toBe(true);
    const kept = overlayFetched({ stateJurisdiction: { text: 'Ghatak 5 (Ahmedabad)', division: 'Div IV' } },
      { stateJurisdiction: { text: 'Ghatak 5 (Ahmedabad)', code: 'GJ005' } }, ['stateJurisdiction']);
    expect(kept.stateJurisdiction).toEqual({ text: 'Ghatak 5 (Ahmedabad)', code: 'GJ005', division: 'Div IV' });
  });

  it('pasted "NA" values are not stated, and a status is read by its first word', () => {
    const { fields, missing, notes } = readPortalDetails(JSON.stringify({
      lgnm: 'NRI LTD', tradeNam: 'NA', ctb: 'NA', sts: 'Cancelled suo-moto', nba: ['NA', 'Supplier of Services'],
      pradr: { addr: { bno: 'NA', st: 'Main Road', pncd: '-' } },
    }));
    expect(fields).toMatchObject({ legalName: 'NRI LTD', status: 'CANCELLED', natureOfBusiness: ['Supplier of Services'] });
    expect(fields.principalAddress).toEqual({ street: 'Main Road' });
    expect(fields.tradeName).toBeUndefined();
    expect(fields.constitutionOfBusiness).toBeUndefined();
    expect(missing).toEqual(expect.arrayContaining(['Trade Name', 'Constitution']));
    expect(missing).not.toContain('Status');
    expect(notes).toEqual([]);
    // A status the register does not know: named, not listed as missing, and to be chosen.
    const unknown = readPortalDetails(JSON.stringify({ lgnm: 'X', sts: 'Under Review' }));
    expect(unknown.unknownStatus).toBe('Under Review');
    expect(unknown.missing).not.toContain('Status');
    expect(unknown.notes.join(' ')).toMatch(/"Under Review" is not one the register knows: choose the status/);
  });
});

describe('third review: the paste reader reads a record as the server does', () => {
  it('says which GSTIN the pasted record is about (details about another GSTIN are never filled in)', () => {
    expect(readPortalDetails(JSON.stringify({ gstin: '29aafcd5862r1zr', lgnm: 'DEFMACRO SOFTWARE PRIVATE LIMITED' })).gstin).toBe('29AAFCD5862R1ZR');
    expect(readPortalDetails(JSON.stringify({ lgnm: 'NO GSTIN IN IT' })).gstin).toBeUndefined();
    // A provider's whole answer is read through to its record.
    expect(readPortalDetails(JSON.stringify({ data: { status_cd: '1', data: { gstin: '24AAACZ0629H1ZI', lgnm: 'ZYDUS' } } })).fields.legalName).toBe('ZYDUS');
  });

  it('an empty value says "none" and clears; a placeholder says nothing; a cancelled record keeps its date', () => {
    const reinstated = readPortalDetails(JSON.stringify({ lgnm: 'REINSTATED LTD', sts: 'Active', cxdt: '', tradeNam: '', nba: [], adadr: [] }));
    expect(reinstated.fields).toMatchObject({ cancellationDate: '', tradeName: '', natureOfBusiness: [], additionalAddresses: [] });
    expect(reinstated.missing).not.toEqual(expect.arrayContaining(['Cancellation Date']));
    expect(reinstated.missing).not.toContain('Trade Name');
    expect(readPortalDetails(JSON.stringify({ lgnm: 'X', sts: 'Active', cxdt: 'NA' })).fields.cancellationDate).toBe('');
    const cancelled = readPortalDetails(JSON.stringify({ lgnm: 'X', sts: 'Cancelled suo-moto', cxdt: 'NA', nba: ['NA'] }));
    expect(cancelled.fields).not.toHaveProperty('cancellationDate');
    expect(cancelled.fields).not.toHaveProperty('natureOfBusiness');
    expect(cancelled.notes.join(' ')).toMatch(/cancelled but give no cancellation date/);
    const bad = readPortalDetails(JSON.stringify({ lgnm: 'X', sts: 'Active', rgdt: '31/02/2019' }));
    expect(bad.fields).not.toHaveProperty('registrationDate');
    expect(bad.notes.join(' ')).toMatch(/registration date "31\/02\/2019" is not a date/);
  });

  it('keeps a jurisdiction\'s text and code, and splits it only before a label (as the server does)', () => {
    const { fields } = readPortalDetails(JSON.stringify({
      lgnm: 'X', sts: 'Active', stj: 'State - Karnataka,Division - DGSTO-4, Bengaluru,LOCAL GST Office - LGSTO 015 - Bengaluru', stjCd: 'KA004',
      ctj: 'RANGE V', ctjCd: 'WT0405',
    }));
    expect(fields.stateJurisdiction).toEqual({
      text: 'State - Karnataka,Division - DGSTO-4, Bengaluru,LOCAL GST Office - LGSTO 015 - Bengaluru', code: 'KA004',
      state: 'Karnataka', division: 'DGSTO-4, Bengaluru',
    });
    expect(fields.centralJurisdiction).toEqual({ text: 'RANGE V', code: 'WT0405' });
  });

  it('reads every value the server reads: the nature, landmark and coordinates of a place, e-invoice, filing, last update, core activity', () => {
    const { fields, missing } = readPortalDetails(JSON.stringify({
      lgnm: 'X', sts: 'Active', einvoiceStatus: 'Yes', filingFreq: 'MONTHLY', lstupdt: '21/Sep/2020', ntcrbs: 'Manufacturer',
      pradr: { addr: { bno: 'Plot 45', loc: 'Bhosari', locality: 'MIDC', landMark: 'Near the water tank', lt: '18.62', lg: '73.84', pncd: '411026' }, ntr: 'Factory / Manufacturing, Wholesale Business' },
      adadr: [{ addr: { st: 'Plot 2', pncd: '382213' }, ntr: ['Warehouse / Depot', 'NA'] }],
    }));
    expect(fields).toMatchObject({
      einvoiceStatus: 'YES', filingFrequency: 'MONTHLY', gstLastUpdated: '2020-09-21', coreBusinessActivity: 'Manufacturer',
      principalAddress: { building: 'Plot 45', locality: 'Bhosari, MIDC', landmark: 'Near the water tank', latitude: '18.62', longitude: '73.84', pincode: '411026', nature: 'Factory / Manufacturing, Wholesale Business' },
      additionalAddresses: [{ street: 'Plot 2', pincode: '382213', nature: 'Warehouse / Depot' }],
    });
    expect(missing).not.toContain('e-Invoice Enabled');
    expect(toInputDate('21/Sep/2020')).toBe('2020-09-21');
  });

  it('a list of places with an entry that has no details is not used (the saved places stay), and says so', () => {
    const { fields, notes } = readPortalDetails(JSON.stringify({
      lgnm: 'X', sts: 'Active', adadr: [{ addr: { st: 'Unit 1', pncd: '396195' } }, { addr: { bno: 'NA', st: 'NA', pncd: 'NA' }, ntr: 'NA' }],
    }));
    expect(fields).not.toHaveProperty('additionalAddresses');
    expect(notes.join(' ')).toMatch(/1 of the 2 pasted additional places had no details/);
  });
});
