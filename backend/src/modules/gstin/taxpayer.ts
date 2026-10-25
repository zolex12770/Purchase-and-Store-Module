/**
 * The taxpayer details a GSTIN lookup can return, the outcome of one lookup, and the provider
 * contract. No imports from the providers, so every module can depend on this one.
 */
import type { GstinStatus } from './gstin.js';

export interface GstinAddress {
  fullAddress?: string; building?: string; floor?: string; street?: string; locality?: string;
  city?: string; district?: string; state?: string; pincode?: string;
  landmark?: string; latitude?: string; longitude?: string;
  /** Nature of business at this place, as the source wrote it. */
  nature?: string;
}

/** A jurisdiction: the parts the source labelled, its text as returned, and its code. */
export interface Jurisdiction {
  state?: string; division?: string; range?: string; unitGhatak?: string;
  authority?: string; zone?: string; commissionerate?: string;
  text?: string; code?: string;
}

export interface GoodsOrService { hsn: string; description: string }

/** The fields a provider may return. A lookup carries only those it returned (`provided`). */
export interface TaxpayerDetails {
  legalName: string;
  tradeName: string;
  registrationDate: string | null;
  constitutionOfBusiness: string;
  /** The register's status; absent when the source's word is not one of GSTIN_STATUSES. */
  status: GstinStatus;
  /** The status exactly as the source wrote it. */
  statusText: string;
  taxpayerType: string;
  /** null when the source returned an empty date (not cancelled). */
  cancellationDate: string | null;
  aadhaarAuthenticated: 'YES' | 'NO';
  ekycVerified: 'YES' | 'NO';
  coreBusinessActivity: string;
  natureOfBusiness: string[];
  goodsAndServices: GoodsOrService[];
  additionalTradeNames: string[];
  stateJurisdiction: Jurisdiction;
  centralJurisdiction: Jurisdiction;
  principalAddress: GstinAddress;
  additionalAddresses: GstinAddress[];
  loaLopFrom: string | null;
  loaLopTo: string | null;
  einvoiceStatus: 'YES' | 'NO';
  filingFrequency: string;
  /** When the GST system last updated the registration ("lstupdt"). */
  gstLastUpdated: string | null;
}
export type DetailKey = keyof TaxpayerDetails;

/** What the screen calls each field; also the words used for "not provided by the source". */
export const DETAIL_LABELS: Record<DetailKey, string> = {
  legalName: 'Legal Name of Business',
  tradeName: 'Trade Name',
  registrationDate: 'Effective Date of Registration',
  constitutionOfBusiness: 'Constitution of Business',
  status: 'GSTIN/UIN Status',
  statusText: 'GSTIN/UIN Status (as returned)',
  taxpayerType: 'Taxpayer Type',
  cancellationDate: 'Cancellation Date',
  aadhaarAuthenticated: 'Whether Aadhaar Authenticated',
  ekycVerified: 'Whether e-KYC Verified',
  coreBusinessActivity: 'Nature of Core Business Activity',
  natureOfBusiness: 'Nature of Business Activities',
  goodsAndServices: 'Dealing in Goods and Services',
  additionalTradeNames: 'Additional Trade Names',
  stateJurisdiction: 'State Jurisdiction',
  centralJurisdiction: 'Central Jurisdiction',
  principalAddress: 'Principal Place of Business',
  additionalAddresses: 'Additional Places of Business',
  loaLopFrom: 'LoA/LoP Valid From',
  loaLopTo: 'LoA/LoP Valid To',
  einvoiceStatus: 'e-Invoice Enabled',
  filingFrequency: 'Return Filing Frequency',
  gstLastUpdated: 'Registration Last Updated (GST system)',
};

export type LookupErrorCode =
  | 'TIMEOUT' | 'RATE_LIMITED' | 'SOURCE_UNAVAILABLE' | 'INCOMPLETE_RESPONSE'
  | 'AUTH_FAILED' | 'MISMATCHED_RESPONSE' | 'INVALID_REQUEST'
  /** The provider answered in a way that points at our settings (wrong address or entity), not at the GSTIN. */
  | 'PROVIDER_MISCONFIGURED';

export type LookupOutcome =
  | {
    kind: 'FOUND';
    details: Partial<TaxpayerDetails>;
    /** Fields the source returned (an empty value included: "no additional places"). */
    provided: DetailKey[];
    /** Labels of the fields the source did not return. */
    missingFields: string[];
    /** Things the screen should say about this answer (an unreadable date, an unknown status word). */
    notes: string[];
    /** When this answer came back from the provider (ISO). */
    fetchedAt: string;
    /** The provider's request id, for its support desk. */
    reference: string | null;
    /** The GSTN record as the provider returned it (kept with a saved record; never logged). */
    raw: unknown;
    /** true for a provider's test environment: sample data, never saved as a real record. */
    testData: boolean;
  }
  | { kind: 'NOT_FOUND'; message: string }
  /** No automatic source: the user verifies on the official portal and saves manually. */
  | { kind: 'MANUAL_ONLY'; message: string }
  | { kind: 'ERROR'; code: LookupErrorCode; message: string };

export interface ProviderReadiness { ready: boolean; missing: string[] }

/** LIVE: real taxpayer records. TEST: the provider's test environment (sample data, never saved). */
export type ProviderEnvironment = 'LIVE' | 'TEST';

/** An administrator's "Check connection": the provider's sign-in step only, no lookup is spent. */
export type ConnectionCheck =
  | { ok: true; environment: ProviderEnvironment; message: string }
  | { ok: false; code: LookupErrorCode; message: string };

export interface GstinProvider {
  /** Stored as the record's source_provider. */
  readonly code: string;
  readonly name: string;
  /** True only for a provider that fetches details without a person. */
  readonly automated: boolean;
  /** Which of its settings (backend/.env names, never values) are missing. */
  readiness(): ProviderReadiness;
  lookup(gstin: string, signal: AbortSignal): Promise<LookupOutcome>;
  /** Automated providers: which environment the settings point at. */
  environment?(): ProviderEnvironment;
  /** Automated providers: check the credentials with the provider's sign-in step only. */
  checkConnection?(signal: AbortSignal): Promise<ConnectionCheck>;
}
