import { describe, it, expect } from 'vitest';
import {
  gstinProblem, gstinCheckCharacter, normalizeGstin, readPortalDetails, toInputDate, formatAddress, statusTone,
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
    expect(fields.cancellationDate).toBeUndefined();
    // Not in the pasted data, so listed as missing and never filled with a guess.
    expect(missing).toEqual(expect.arrayContaining(['Cancellation Date', 'Aadhaar Authenticated', 'e-KYC Verified']));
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
