/**
 * GSTIN Lookup & Taxpayer Register.
 *
 * 1. Type a GSTIN/UIN and press Search: its format and check character are checked here and on
 *    the server, and the server asks the configured provider (ClearTax or Sandbox GST API) for the
 *    taxpayer's registration. The answer is shown here as a LIVE result (provider and fetch time),
 *    apart from any record already SAVED in the register. A field the provider does not return
 *    says "Not provided by source"; nothing is guessed.
 * 2. "Save Record" stores the fetched details (the server records the provider, fetch time and its
 *    own copy of the answer); "Review before saving" opens them in the form first. "Save Record"
 *    again updates the one row and keeps saved values the provider did not return; the review form
 *    shows those too, and saves the record as it shows it.
 * 3. Without a configured provider, or when it fails, the official GST portal is the fallback: the
 *    user reads the details there (its CAPTCHA is never bypassed) and enters them in the form.
 * 4. The saved register: search, state and status filters, pages, and Excel / CSV exports.
 */
import { useEffect, useRef, useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Search, ExternalLink, Download, FileSpreadsheet, Building2, MapPin, Plus, Edit3, Eye, Trash2, ClipboardPaste, RefreshCw, Save, PlugZap,
} from 'lucide-react';
import { api, qs, ApiError, type PageMeta } from '../../lib/api';
import { PageHeader } from '../../layout/AppShell';
import {
  Button, Card, Input, Badge, LoadingBlock, EmptyState, ErrorState, Modal, Field, Select, Textarea, Banner,
} from '../../components/ui';
import { HelpStrip } from '../../components/simple';
import { useToast } from '../../components/Toast';
import { useAuth } from '../../lib/auth';
import { useDownload } from '../../lib/useDownload';
import { formatDate } from '../../lib/format';
import {
  gstinProblem, normalizeGstin, readPortalDetails, NOTHING_READABLE, formatAddress, statusLabel, statusTone, goodsLines, overlayFetched, providerBadge,
  jurisdictionOfficeChanged,
  GSTIN_STATUS_OPTIONS, YES_NO_OPTIONS, TAXPAYER_TYPES, ADDRESS_PARTS, NOT_PROVIDED, LOOKUP_ERROR_TITLES,
  type GstinAddress, type GoodsOrService, type Jurisdiction, type LookupOutcome, type FetchedKey,
  type ProviderInfo, type ConnectionCheckResult,
} from '../../lib/gstin';
import { ConnectProviderCard } from './ConnectProviderCard';

export interface GstinRecord {
  id: number;
  gstin: string;
  kind: 'REGULAR' | 'SPECIAL' | null;
  gstinState: string | null;
  /** From the GSTIN itself (characters 3-12 of a PAN-based one); null for a special registration. */
  pan: string | null;
  legalName: string;
  tradeName: string;
  registrationDate: string | null;
  constitutionOfBusiness: string;
  status: string;
  taxpayerType: string;
  cancellationDate: string | null;
  aadhaarAuthenticated: string;
  ekycVerified: string;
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
  einvoiceStatus: string;
  filingFrequency: string;
  gstLastUpdated: string | null;
  sourceProvider: string;
  sourceReference: string | null;
  lookupTimestamp: string | null;
  createdAt: string | null;
  createdByName: string | null;
  updatedAt: string | null;
  updatedByName: string | null;
}
/** `rechecked` false: a "keep its source" edit or the same fetch saved again, neither a check (the last-checked time stays). */
type SaveResult = GstinRecord & { outcome: 'CREATED' | 'UPDATED' | 'UNCHANGED'; changedFields: string[]; rechecked?: boolean };

interface LookupResponse {
  gstin: string;
  formatValid: boolean;
  formatNote: string;
  structure: { kind: 'REGULAR' | 'SPECIAL'; stateCode: string; stateName: string; pan: string | null; panEntityType: string } | null;
  verification: { provider: string; providerName: string; automated: boolean; note: string | null; outcome: LookupOutcome };
  officialPortal: { searchUrl: string; portalName: string; instructions: string };
  savedRecord: GstinRecord | null;
  sourceConfig: { configuredProvider: string; automatedLookupAvailable: boolean };
}
type Found = Extract<LookupOutcome, { kind: 'FOUND' }>;

/** The form: lists as one entry per line. */
interface FormState {
  gstin: string; legalName: string; tradeName: string; status: string; registrationDate: string;
  constitutionOfBusiness: string; taxpayerType: string; cancellationDate: string;
  aadhaarAuthenticated: string; ekycVerified: string; coreBusinessActivity: string;
  natureOfBusiness: string; additionalTradeNames: string; goodsAndServices: string;
  stateJurisdiction: Record<string, string>; centralJurisdiction: Record<string, string>;
  principalAddress: GstinAddress; additionalAddresses: GstinAddress[];
  loaLopFrom: string; loaLopTo: string;
  einvoiceStatus: string; filingFrequency: string; gstLastUpdated: string;
  /** UNCHANGED (editing a saved record): keep its source and last-checked time; the edit is audited. */
  sourceProvider: 'OFFICIAL_PORTAL' | 'MANUAL_ENTRY' | 'UNCHANGED';
  /** Set when the form holds a provider's answer: the save names the fetch, not a manual source. */
  fetched: { lookupId: string; providerName: string; fetchedAt: string } | null;
}
const emptyRecord = (gstin: string): GstinRecord => ({
  id: 0, gstin, kind: null, gstinState: null, pan: null, legalName: '', tradeName: '', registrationDate: null, constitutionOfBusiness: '',
  status: '', taxpayerType: '', cancellationDate: null, aadhaarAuthenticated: 'NOT_AVAILABLE', ekycVerified: 'NOT_AVAILABLE',
  coreBusinessActivity: '', natureOfBusiness: [], goodsAndServices: [], additionalTradeNames: [], stateJurisdiction: {},
  centralJurisdiction: {}, principalAddress: {}, additionalAddresses: [], loaLopFrom: null, loaLopTo: null,
  einvoiceStatus: 'NOT_AVAILABLE', filingFrequency: '', gstLastUpdated: null, sourceProvider: 'OFFICIAL_PORTAL',
  sourceReference: null, lookupTimestamp: null, createdAt: null, createdByName: null, updatedAt: null, updatedByName: null,
});
const formFromRecord = (r: GstinRecord): FormState => ({
  gstin: r.gstin, legalName: r.legalName, tradeName: r.tradeName, status: r.status,
  registrationDate: r.registrationDate ?? '', constitutionOfBusiness: r.constitutionOfBusiness, taxpayerType: r.taxpayerType,
  cancellationDate: r.cancellationDate ?? '', aadhaarAuthenticated: r.aadhaarAuthenticated, ekycVerified: r.ekycVerified,
  coreBusinessActivity: r.coreBusinessActivity,
  natureOfBusiness: r.natureOfBusiness.join('\n'), additionalTradeNames: r.additionalTradeNames.join('\n'),
  goodsAndServices: goodsLines(r.goodsAndServices),
  stateJurisdiction: { ...(r.stateJurisdiction as Record<string, string>) }, centralJurisdiction: { ...(r.centralJurisdiction as Record<string, string>) },
  principalAddress: { ...r.principalAddress }, additionalAddresses: r.additionalAddresses.map((a) => ({ ...a })),
  loaLopFrom: r.loaLopFrom ?? '', loaLopTo: r.loaLopTo ?? '',
  einvoiceStatus: r.einvoiceStatus, filingFrequency: r.filingFrequency, gstLastUpdated: r.gstLastUpdated ?? '',
  // A hand edit of a saved record keeps its source and check time unless the user says a new check
  // happened ("Read on the official GST portal now" / "From a document"): an edit is not a check.
  sourceProvider: r.id ? 'UNCHANGED' : 'OFFICIAL_PORTAL',
  fetched: null,
});
const lines = (s: string) => s.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);

const NA = 'Not available';
const YES_NO_WORD: Record<string, string> = { YES: 'Yes', NO: 'No', NOT_AVAILABLE: NA };
const SOURCE_WORD: Record<string, string> = {
  OFFICIAL_PORTAL: 'Official GST portal (checked by a person)', MANUAL_ENTRY: 'Entered from a document',
  CLEARTAX: 'ClearTax GST API (automatic)', SANDBOX: 'Sandbox GST API (automatic)',
};
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' }) : '');

/** What a "Check connection" answer depends on: the provider, whether it is connected, the keys' environment and what is missing. */
const statusKeyOf = (info: ProviderInfo | null) => (info ? [info.provider, info.connected, info.environment, info.missing.join(',')].join('|') : 'none');

/** The form's labels, for a server refusal that names a field (its path, e.g. additionalAddresses.2.pincode). */
const FORM_LABELS: Record<string, string> = {
  gstin: 'GSTIN / UIN', legalName: 'Legal Name of Business', tradeName: 'Trade Name', status: 'GSTIN/UIN status',
  registrationDate: 'Effective Date of Registration', constitutionOfBusiness: 'Constitution of Business', taxpayerType: 'Taxpayer Type',
  cancellationDate: 'Cancellation Date', aadhaarAuthenticated: 'Aadhaar Authenticated', ekycVerified: 'e-KYC Verified',
  coreBusinessActivity: 'Nature of Core Business Activity', natureOfBusiness: 'Nature of Business Activities',
  goodsAndServices: 'Dealing in Goods and Services', additionalTradeNames: 'Additional Trade Names',
  stateJurisdiction: 'State Jurisdiction', centralJurisdiction: 'Central Jurisdiction', principalAddress: 'Principal Place of Business',
  additionalAddresses: 'Additional Places of Business', loaLopFrom: 'LoA/LoP Valid From', loaLopTo: 'LoA/LoP Valid To',
  einvoiceStatus: 'e-Invoice Enabled', filingFrequency: 'Return Filing Frequency', gstLastUpdated: 'Registration Last Updated',
  sourceProvider: 'Source',
};
const fieldLabel = (path: string) => {
  const [head, ...rest] = path.split('.');
  const part = rest.map((p) => (/^\d+$/.test(p) ? `place ${Number(p) + 1}` : p)).join(', ');
  return `${FORM_LABELS[head ?? ''] ?? head}${part ? ` (${part})` : ''}`;
};
/**
 * A refusal for the open form's banner. The server's generic "Please correct the highlighted
 * fields." highlights nothing on this form, so each field is named with its reason.
 */
function refusalText(err: unknown): string {
  if (!(err instanceof ApiError)) return `Could not save the GSTIN record${err instanceof Error && err.message ? `: ${err.message}` : ''}.`;
  const reference = err.status >= 500 && err.requestId ? ` (Reference: ${err.requestId})` : '';
  if (err.issues.length && /highlighted fields/i.test(err.message)) {
    return `Please correct: ${err.issues.map((i) => `${fieldLabel(i.field)}: ${i.message}`).join(' ')}${reference}`;
  }
  return `${err.message}${reference}`;
}
const grid = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 'var(--sp-3)' } as const;
const panel = { padding: 'var(--sp-3)', background: 'var(--bg-inset)', borderRadius: 6 } as const;
const STATE_PARTS = [['state', 'State'], ['division', 'Division'], ['range', 'Range'], ['unitGhatak', 'Unit / Ghatak']] as const;
const CENTRAL_PARTS = [['authority', 'Authority / State'], ['zone', 'Zone'], ['commissionerate', 'Commissionerate'], ['division', 'Division'], ['range', 'Range']] as const;

function Detail({ label, value, missing, empty = NA }: { label: string; value?: string | null; missing?: boolean; empty?: string }) {
  const shown = missing ? NOT_PROVIDED : value || empty;
  return (
    <>
      <span style={{ color: 'var(--text-muted)' }}>{label}</span>
      <span style={{ color: missing || !value ? 'var(--text-faint)' : undefined, overflowWrap: 'anywhere' }}>{shown}</span>
    </>
  );
}
function Section({ title, children, wide }: { title: string; children: React.ReactNode; wide?: boolean }) {
  return (
    <div style={{ ...panel, gridColumn: wide ? '1 / -1' : undefined, minWidth: 0 }}>
      <div style={{ fontWeight: 700, fontSize: 'var(--text-sm)', marginBottom: 8 }}>{title}</div>
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(110px, auto) 1fr', gap: '4px 10px', fontSize: 'var(--text-sm)' }}>{children}</div>
    </div>
  );
}
function GoodsTable({ rows }: { rows: GoodsOrService[] }) {
  return (
    <div style={{ overflowX: 'auto' }}>
      <table className="table" style={{ width: '100%' }}>
        <thead><tr><th style={{ width: 110 }}>HSN / SAC</th><th>Description</th></tr></thead>
        <tbody>{rows.map((g, i) => <tr key={i}><td style={{ fontFamily: 'var(--font-mono)' }}>{g.hsn || '—'}</td><td>{g.description || '—'}</td></tr>)}</tbody>
      </table>
    </div>
  );
}

/** A provider's answer, field by field; a field it did not return says so. */
function FetchedView({ found, gstin }: { found: Found; gstin: string }) {
  const d = found.details;
  const has = (k: FetchedKey) => found.provided.includes(k);
  const yn = (v?: string) => (v ? YES_NO_WORD[v] ?? v : '');
  const sj = d.stateJurisdiction ?? {};
  const cj = d.centralJurisdiction ?? {};
  const pa = d.principalAddress ?? {};
  return (
    <div style={{ ...grid, gridTemplateColumns: 'repeat(auto-fit, minmax(270px, 1fr))' }}>
      <Section title="Registration summary" wide>
        <Detail label="GSTIN/UIN" value={gstin} />
        <Detail label="Legal Name of Business" value={d.legalName} missing={!has('legalName')} />
        <Detail label="Trade Name" value={d.tradeName} missing={!has('tradeName')} empty="None" />
        <Detail label="Effective Date of Registration" value={d.registrationDate ? formatDate(d.registrationDate) : null} missing={!has('registrationDate')} />
        <Detail label="Constitution of Business" value={d.constitutionOfBusiness} missing={!has('constitutionOfBusiness')} />
        <Detail label="GSTIN/UIN Status" value={d.statusText} missing={!has('statusText')} />
        <Detail label="Taxpayer Type" value={d.taxpayerType} missing={!has('taxpayerType')} />
        <Detail label="Cancellation Date" value={d.cancellationDate ? formatDate(d.cancellationDate) : null} missing={!has('cancellationDate')} empty="None (not cancelled)" />
        <Detail label="e-Invoice enabled" value={yn(d.einvoiceStatus)} missing={!has('einvoiceStatus')} />
        <Detail label="Return filing frequency" value={d.filingFrequency} missing={!has('filingFrequency')} />
        <Detail label="Registration last updated" value={d.gstLastUpdated ? formatDate(d.gstLastUpdated) : null} missing={!has('gstLastUpdated')} />
      </Section>
      <Section title="State jurisdiction">
        {STATE_PARTS.map(([k, label]) => <Detail key={k} label={label} value={sj[k]} missing={!sj[k]} />)}
        <Detail label="As returned" value={[sj.text, sj.code && `(code ${sj.code})`].filter(Boolean).join(' ')} missing={!has('stateJurisdiction')} />
      </Section>
      <Section title="Central jurisdiction">
        {CENTRAL_PARTS.map(([k, label]) => <Detail key={k} label={label} value={cj[k]} missing={!cj[k]} />)}
        <Detail label="As returned" value={[cj.text, cj.code && `(code ${cj.code})`].filter(Boolean).join(' ')} missing={!has('centralJurisdiction')} />
      </Section>
      <Section title="Principal place of business" wide>
        <Detail label="Address" value={formatAddress(pa)} missing={!has('principalAddress')} />
        {has('principalAddress') && ADDRESS_PARTS.map(({ key, label }) => <Detail key={key} label={label} value={pa[key]} missing={!pa[key]} />)}
        {(pa.latitude || pa.longitude) && <Detail label="Latitude, longitude" value={[pa.latitude, pa.longitude].filter(Boolean).join(', ')} />}
      </Section>
      <Section title="Additional business information" wide>
        <Detail label="Nature of Core Business Activity" value={d.coreBusinessActivity} missing={!has('coreBusinessActivity')} />
        <Detail label="Nature of Business Activities" value={(d.natureOfBusiness ?? []).join(', ')} missing={!has('natureOfBusiness')} empty="None" />
        <Detail label="Additional Trade Names" value={(d.additionalTradeNames ?? []).join(', ')} missing={!has('additionalTradeNames')} empty="None" />
        <Detail label="Whether Aadhaar Authenticated" value={yn(d.aadhaarAuthenticated)} missing={!has('aadhaarAuthenticated')} />
        <Detail label="Whether e-KYC Verified" value={yn(d.ekycVerified)} missing={!has('ekycVerified')} />
        <Detail label="LoA/LoP valid from" value={d.loaLopFrom ? formatDate(d.loaLopFrom) : null} missing={!has('loaLopFrom')} />
        <Detail label="LoA/LoP valid to" value={d.loaLopTo ? formatDate(d.loaLopTo) : null} missing={!has('loaLopTo')} />
        <Detail label="Dealing in Goods and Services" value={has('goodsAndServices') ? `${d.goodsAndServices?.length ?? 0} row(s) below` : null} missing={!has('goodsAndServices')} />
        <Detail label="Additional Places of Business" value={d.additionalAddresses?.length ? String(d.additionalAddresses.length) : null} missing={!has('additionalAddresses')} empty="None" />
      </Section>
      {has('goodsAndServices') && (d.goodsAndServices?.length ?? 0) > 0 && (
        <div style={{ ...panel, gridColumn: '1 / -1' }}>
          <div style={{ fontWeight: 700, fontSize: 'var(--text-sm)', marginBottom: 6 }}>Dealing in Goods and Services</div>
          <GoodsTable rows={d.goodsAndServices!} />
        </div>
      )}
      {has('additionalAddresses') && (d.additionalAddresses?.length ?? 0) > 0 && (
        <div style={{ ...panel, gridColumn: '1 / -1' }}>
          <div style={{ fontWeight: 700, fontSize: 'var(--text-sm)', marginBottom: 6 }}>Additional places of business ({d.additionalAddresses!.length})</div>
          <ol style={{ margin: 0, paddingLeft: 20, fontSize: 'var(--text-sm)' }}>
            {d.additionalAddresses!.map((a, i) => <li key={i} style={{ overflowWrap: 'anywhere' }}>{formatAddress(a) || NOT_PROVIDED}{a.nature ? ` — ${a.nature}` : ''}</li>)}
          </ol>
        </div>
      )}
    </div>
  );
}

export default function GstinLookupPage() {
  const queryClient = useQueryClient();
  const toast = useToast();
  const download = useDownload();
  const { can } = useAuth();
  const mayCreate = can('supplier.create');
  const mayEdit = can('supplier.edit');
  const mayExport = can('supplier.export');

  const [inputGstin, setInputGstin] = useState('');
  const [activeGstin, setActiveGstin] = useState<string | null>(null);
  const [selected, setSelected] = useState<GstinRecord | null>(null);

  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<GstinRecord | null>(null);
  const [form, setForm] = useState<FormState>(formFromRecord(emptyRecord('')));
  const [formError, setFormError] = useState<string | null>(null);
  // The form is long: a message shown above its fields is brought into view (the buttons are at its foot).
  const formErrorRef = useRef<HTMLDivElement>(null);
  useEffect(() => { if (formError) formErrorRef.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' }); }, [formError]);
  const [pasteText, setPasteText] = useState('');
  const [pasteNote, setPasteNote] = useState<string | null>(null);
  const saving = useRef(false);

  const [search, setSearch] = useState('');
  const [stateFilter, setStateFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [page, setPage] = useState(1);
  const pageSize = 15;

  const inputProblem = inputGstin ? gstinProblem(inputGstin) : null;

  // One provider call per press of Search: no refetch on focus or reconnect (a lookup may be billed).
  const lookup = useQuery({
    queryKey: ['gstin-lookup', activeGstin],
    queryFn: () => api.get<LookupResponse>(`/gstin/lookup/${activeGstin}`),
    enabled: Boolean(activeGstin),
    staleTime: Infinity,
    // Dropped as soon as another GSTIN is searched: coming back to a number always fetches afresh,
    // never shows an older answer (or an older saved-record snapshot) as the live result.
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  });
  // Only ever the answer for the number being shown (never a previous search's).
  const result = lookup.data && lookup.data.gstin === activeGstin ? lookup.data : null;
  const outcome = result?.verification.outcome ?? null;
  const found: Found | null = outcome?.kind === 'FOUND' ? outcome : null;

  const filters = { search: search.trim() || undefined, state: stateFilter.trim() || undefined, status: statusFilter || undefined };
  const filtered = Boolean(filters.search || filters.state || filters.status);
  const register = useQuery({
    queryKey: ['gstin-records', filters, page],
    queryFn: () => api.getWithMeta<GstinRecord[], PageMeta>(`/gstin/records${qs({ ...filters, page, pageSize })}`),
  });

  // Whether a GSTIN data provider is connected. The server reads its settings when they change (no
  // restart), so this is re-read when the page regains focus, after a check, and when a search's
  // answer came from a different provider than the one shown. It costs no provider call.
  const providerInfo = useQuery({
    queryKey: ['gstin-provider'],
    queryFn: () => api.get<ProviderInfo>('/gstin/provider'),
    staleTime: 15_000,
    refetchOnWindowFocus: true,
    retry: false,
  });
  const providerSyncedFor = useRef<unknown>(null);
  useEffect(() => {
    const sc = result?.sourceConfig;
    const shownInfo = providerInfo.data;
    // Once per answer, so a setting changed after the search cannot start a refetch loop.
    if (!sc || !shownInfo || providerSyncedFor.current === result) return;
    providerSyncedFor.current = result;
    if (sc.configuredProvider !== shownInfo.provider || sc.automatedLookupAvailable !== shownInfo.connected) void providerInfo.refetch();
  }, [result, providerInfo]);
  // A check's answer is shown only while the status it was given under still holds: once the
  // settings change (a focus refetch), it would contradict the badge.
  const [check, setCheck] = useState<{ result: ConnectionCheckResult; status: string } | null>(null);
  const checkConnection = useMutation({
    mutationFn: () => api.post<ConnectionCheckResult>('/gstin/provider/check', {}),
    onSuccess: async (r) => {
      const fresh = await providerInfo.refetch();
      setCheck({ result: r, status: statusKeyOf(fresh.data ?? null) });
    },
    onError: (err) => toast.fromError(err, 'Could not check the provider connection'),
  });
  const info = providerInfo.data ?? null;
  const checkResult = check && check.status === statusKeyOf(info) ? check.result : null;
  useEffect(() => { if (check && check.status !== statusKeyOf(info)) setCheck(null); }, [check, info]);
  // No answer at all (the backend down or older than this page): say so, never "checking…" for ever.
  const badge = !info && providerInfo.isError ? { tone: 'neutral' as const, label: 'Automatic lookup: status unavailable' } : providerBadge(info);

  const save = useMutation({
    mutationFn: (payload: Record<string, unknown>) => api.post<SaveResult>('/gstin/records', payload),
    onSuccess: (saved) => {
      setSelected(saved);
      void queryClient.invalidateQueries({ queryKey: ['gstin-records'] });
      // The live answer stays as it was; only its "saved record" part changes (no new provider call).
      queryClient.setQueryData<LookupResponse>(['gstin-lookup', saved.gstin], (old) => (old ? { ...old, savedRecord: saved } : old));
      setModalOpen(false);
      if (saved.outcome === 'CREATED') toast.success('Saved to the register', `${saved.gstin} · ${saved.legalName}`);
      else if (saved.outcome === 'UPDATED') toast.success('Record updated', `${saved.gstin}: ${saved.changedFields.length} field(s) changed.`);
      else if (saved.rechecked === false) toast.info('Nothing changed', `${saved.gstin}: no field changed. This was not a new check, so its last-checked time stays as it was.`);
      else toast.info('Nothing changed', `${saved.gstin} was already up to date; its last-checked time was updated.`);
    },
    onError: (err) => {
      // In the open form a refusal (a source to choose, a record saved meanwhile) is shown above its
      // fields, not in a toast: an error toast stays until dismissed and would cover the form's buttons.
      if (!modalOpen) { toast.fromError(err, 'Could not save the GSTIN record'); return; }
      setFormError(refusalText(err));
    },
    onSettled: () => { saving.current = false; },
  });

  const runSearch = () => {
    const g = normalizeGstin(inputGstin);
    if (!g || gstinProblem(g) || lookup.isFetching) return;
    setInputGstin(g);
    setSelected(null);
    if (g === activeGstin) void lookup.refetch(); // Search again = a fresh lookup
    else setActiveGstin(g);
  };
  const clearSearch = () => { setInputGstin(''); setActiveGstin(null); setSelected(null); };
  const openPortal = () => window.open('https://services.gst.gov.in/services/searchtp/', '_blank', 'noopener,noreferrer');

  const openForm = (record: GstinRecord | null, gstin = '') => {
    setEditing(record);
    setForm(formFromRecord(record ?? emptyRecord(gstin)));
    setFormError(null);
    setPasteText('');
    setPasteNote(null);
    setModalOpen(true);
  };
  /**
   * "Enter manually": a new record for the searched GSTIN, or its saved record when the search shows
   * it is already in the register (a second, new record would only be refused).
   */
  const enterManually = () => (result?.savedRecord ? openForm(result.savedRecord) : openForm(null, activeGstin ?? ''));
  /** The form holding the provider's answer laid over the saved record (if any). */
  const openFetchedForm = (f: Found, gstin: string, saved: GstinRecord | null, providerName: string) => {
    const merged = overlayFetched(saved ?? emptyRecord(gstin), f.details, f.provided) as GstinRecord;
    setEditing(saved);
    setForm({ ...formFromRecord(merged), fetched: { lookupId: f.lookupId, providerName, fetchedAt: f.fetchedAt } });
    // Whichever way the form is opened, say what the user must still decide.
    setFormError(!f.details.legalName ? 'The source did not return the legal name: type it, then save.'
      : !f.details.status ? `The source's status "${f.details.statusText ?? ''}" is not one the register knows: choose the status, then save.`
        : null);
    setPasteText('');
    setPasteNote(null);
    setModalOpen(true);
  };

  /** "Save Record" on a live answer: straight to the register when it has a name and a status. */
  const saveFetched = (f: Found, data: LookupResponse) => {
    if (saving.current) return;
    if (!f.details.legalName || !f.details.status) {
      openFetchedForm(f, data.gstin, data.savedRecord, data.verification.providerName);
      return;
    }
    saving.current = true;
    const d = f.details;
    save.mutate({
      gstin: data.gstin, lookupId: f.lookupId,
      ...Object.fromEntries(f.provided.filter((k) => k !== 'statusText').map((k) => [k, d[k]])),
      legalName: d.legalName, status: d.status,
      // No saved record when searched: a record saved meanwhile refuses this save (never overwritten unseen).
      ...(data.savedRecord ? { expectedUpdatedAt: data.savedRecord.updatedAt } : { expectNew: true }),
    });
  };

  const applyPaste = () => {
    let read: ReturnType<typeof readPortalDetails>;
    try {
      read = readPortalDetails(pasteText);
    } catch (err) {
      setPasteNote(err instanceof Error && err.message === NOTHING_READABLE
        ? 'Nothing in the pasted text is a taxpayer detail this screen can read, so nothing was filled in and the source was not changed. Copy the details from the official GST portal, or type them into the form.'
        : 'That is not portal data this screen can read. Type the details into the form instead.');
      return;
    }
    const { gstin, fields, missing, notes, unknownStatus } = read;
    // The server's rule for a provider's answer: details about another GSTIN are never filled in under this one.
    const formGstin = normalizeGstin(form.gstin);
    if (gstin && formGstin && gstin !== formGstin) {
      setPasteNote(`These details are about ${gstin}, not ${formGstin}, so nothing was filled in.`);
      return;
    }
    setForm((f) => {
      const next: FormState = { ...f };
      if (gstin && !normalizeGstin(f.gstin)) next.gstin = gstin;
      // Every value the paste states is applied, an empty one too (it clears); one it does not state is left as it is.
      for (const k of ['legalName', 'tradeName', 'taxpayerType', 'registrationDate', 'constitutionOfBusiness', 'cancellationDate',
        'aadhaarAuthenticated', 'ekycVerified', 'coreBusinessActivity', 'einvoiceStatus', 'filingFrequency', 'gstLastUpdated'] as const) {
        if (k in fields) next[k] = fields[k] ?? '';
      }
      // A status the register does not know empties the field, so it is chosen, never left as it was.
      if (fields.status) next.status = fields.status;
      else if (unknownStatus) next.status = '';
      if (fields.natureOfBusiness) next.natureOfBusiness = fields.natureOfBusiness.join('\n');
      // Another office replaces the jurisdiction whole; the same office keeps the parts typed by hand (as after a fetch).
      for (const k of ['stateJurisdiction', 'centralJurisdiction'] as const) {
        const pasted = fields[k];
        if (pasted) next[k] = jurisdictionOfficeChanged(f[k], pasted) ? { ...pasted } as Record<string, string> : { ...f[k], ...pasted } as Record<string, string>;
      }
      if (fields.principalAddress) next.principalAddress = fields.principalAddress;
      if (fields.additionalAddresses) next.additionalAddresses = fields.additionalAddresses;
      // Details copied from the portal now are a new check on the portal.
      next.sourceProvider = 'OFFICIAL_PORTAL';
      return next;
    });
    const said = [...(missing.length ? [`Not in the pasted details (left as they are): ${missing.join(', ')}.`] : []), ...notes];
    setPasteNote(`${said.length ? `Filled what was there. ${said.join(' ')}` : 'Filled every field from the pasted details.'} Source: read on the official GST portal now.`);
  };

  const submit = () => {
    if (saving.current) return; // a second click while the first save runs
    const problem = gstinProblem(form.gstin);
    if (problem) { setFormError(`GSTIN: ${problem}`); return; }
    if (!form.legalName.trim()) { setFormError('Type the Legal Name of Business.'); return; }
    if (!form.status) { setFormError('Choose the GSTIN status.'); return; }
    const pins = [form.principalAddress, ...form.additionalAddresses].map((a) => a.pincode ?? '').filter(Boolean);
    if (pins.some((p) => !/^[1-9][0-9]{5}$/.test(p))) { setFormError('A PIN code has 6 digits.'); return; }
    setFormError(null);
    saving.current = true;
    save.mutate({
      gstin: normalizeGstin(form.gstin),
      legalName: form.legalName, tradeName: form.tradeName, status: form.status,
      registrationDate: form.registrationDate || null, constitutionOfBusiness: form.constitutionOfBusiness,
      taxpayerType: form.taxpayerType, cancellationDate: form.cancellationDate || null,
      aadhaarAuthenticated: form.aadhaarAuthenticated, ekycVerified: form.ekycVerified,
      coreBusinessActivity: form.coreBusinessActivity,
      natureOfBusiness: lines(form.natureOfBusiness), additionalTradeNames: lines(form.additionalTradeNames),
      goodsAndServices: lines(form.goodsAndServices),
      stateJurisdiction: form.stateJurisdiction, centralJurisdiction: form.centralJurisdiction,
      principalAddress: form.principalAddress, additionalAddresses: form.additionalAddresses,
      loaLopFrom: form.loaLopFrom || null, loaLopTo: form.loaLopTo || null,
      einvoiceStatus: form.einvoiceStatus, filingFrequency: form.filingFrequency, gstLastUpdated: form.gstLastUpdated || null,
      ...(form.fetched
        // Fetched details: the server takes their source from its copy of the fetch. For a saved
        // record the form holds every saved field with the answer laid over it, so what it sends is
        // the record (a value cleared here is cleared), guarded by the record's updatedAt.
        ? { lookupId: form.fetched.lookupId, ...(editing ? { replace: true, expectedUpdatedAt: editing.updatedAt } : { expectNew: true }) }
        // The edit form holds every saved field, so what it sends is the record (a cleared field clears).
        // A new record: one saved meanwhile under this GSTIN refuses the save instead of being merged into.
        : { sourceProvider: form.sourceProvider, ...(editing ? { replace: true, expectedUpdatedAt: editing.updatedAt } : { expectNew: true }) }),
    });
  };

  const exportRegister = (format: 'xlsx' | 'csv', all = false) =>
    void download(`/gstin/export${qs({ format, ...(all ? {} : filters) })}`, `zolex-gstin-register.${format}`, 'Could not export the GSTIN register');

  const shown: GstinRecord | null = selected ?? result?.savedRecord ?? null;
  const set = <K extends keyof FormState>(k: K, v: FormState[K]) => setForm((f) => ({ ...f, [k]: v }));
  const setPart = (k: 'stateJurisdiction' | 'centralJurisdiction' | 'principalAddress', part: string, v: string) =>
    setForm((f) => ({ ...f, [k]: { ...f[k], [part]: v } }));
  const setPlace = (i: number, part: keyof GstinAddress, v: string) =>
    setForm((f) => ({ ...f, additionalAddresses: f.additionalAddresses.map((a, j) => (j === i ? { ...a, [part]: v } : a)) }));
  const automated = result?.sourceConfig.automatedLookupAvailable ?? false;

  return (
    <>
      <PageHeader
        title="GSTIN Lookup"
        subtitle="Search a GSTIN, see its registration details, and keep them in one register"
        breadcrumbs={[{ label: 'GSTIN Lookup' }]}
        actions={
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <Badge tone={badge.tone}>{badge.label}</Badge>
            {info?.connected && info.isAdmin && (
              <Button variant="ghost" size="sm" icon={<PlugZap size={14} />} disabled={checkConnection.isPending} onClick={() => checkConnection.mutate()}>
                {checkConnection.isPending ? 'Checking…' : 'Check connection'}
              </Button>
            )}
            <Button variant="secondary" size="sm" icon={<ExternalLink size={14} />} onClick={openPortal}>Open GST Portal</Button>
            {mayCreate && <Button variant="secondary" size="sm" icon={<Plus size={14} />} onClick={enterManually}>Enter manually</Button>}
          </div>
        }
      />

      <HelpStrip>
        1. Type the GSTIN and press Search: the taxpayer's details are fetched and shown here. 2. Check them, then press
        "Save Record". If automatic lookup is not available, verify on the GST portal and enter the details yourself.
      </HelpStrip>

      {info && (!info.connected || info.environment === 'TEST') && (
        <ConnectProviderCard
          info={info}
          onCheck={() => checkConnection.mutate()}
          checking={checkConnection.isPending}
          result={checkResult}
          onOpenPortal={openPortal}
          onEnterManually={mayCreate ? enterManually : undefined}
        />
      )}
      {info?.connected && info.environment === 'LIVE' && checkResult && (
        <Banner tone={checkResult.ok ? 'info' : 'danger'}>{checkResult.message}</Banner>
      )}

      {/* ── Search ─────────────────────────────────────────────────────── */}
      <Card style={{ marginBottom: 'var(--sp-4)' }}>
        <div style={{ padding: 'var(--sp-4)', display: 'flex', gap: 'var(--sp-3)', flexWrap: 'wrap', alignItems: 'flex-end' }}>
          <div style={{ flex: '1 1 280px', minWidth: 0 }}>
            <Field label="GSTIN / UIN" hint="15 letters and digits, e.g. 27AAPFU0939F1ZV" error={inputProblem ?? undefined}>
              <Input
                value={inputGstin}
                maxLength={20}
                aria-label="GSTIN or UIN"
                placeholder="27AAPFU0939F1ZV"
                onChange={(e) => setInputGstin(e.target.value.toUpperCase().replace(/[^0-9A-Z ]/g, ''))}
                onKeyDown={(e) => { if (e.key === 'Enter') runSearch(); }}
                style={{ fontFamily: 'var(--font-mono)', fontWeight: 600, letterSpacing: '0.05em' }}
              />
            </Field>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <Button variant="primary" icon={<Search size={14} />} onClick={runSearch} disabled={!inputGstin || Boolean(inputProblem) || lookup.isFetching}>
              {lookup.isFetching ? 'Searching…' : 'Search'}
            </Button>
            <Button variant="secondary" onClick={clearSearch} disabled={(!inputGstin && !activeGstin) || lookup.isFetching}>Clear</Button>
          </div>
        </div>
      </Card>

      {lookup.isFetching && <Card style={{ marginBottom: 'var(--sp-4)' }}><LoadingBlock label="Checking the number and fetching the taxpayer details…" height={110} /></Card>}
      {lookup.error && !lookup.isFetching && (
        <Card style={{ marginBottom: 'var(--sp-4)' }}><ErrorState error={lookup.error} onRetry={() => void lookup.refetch()} /></Card>
      )}

      {result && outcome && !lookup.isFetching && (
        <Card style={{ marginBottom: 'var(--sp-4)' }}>
          <div style={{ padding: 'var(--sp-4)', display: 'flex', flexDirection: 'column', gap: 'var(--sp-3)' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <span style={{ fontSize: 'var(--text-sm)', color: 'var(--text-muted)' }}>Search Result Based on GSTIN/UIN:</span>
              <span style={{ fontSize: 'var(--text-lg)', fontWeight: 700, fontFamily: 'var(--font-mono)' }}>{result.gstin}</span>
              <Badge tone="success">Format correct</Badge>
              {result.structure && <Badge tone="info">{result.structure.stateName} ({result.structure.stateCode})</Badge>}
              {result.structure?.pan
                ? <Badge tone="neutral">PAN {result.structure.pan} · {result.structure.panEntityType}</Badge>
                : <Badge tone="neutral">{result.structure?.panEntityType}</Badge>}
            </div>

            {found && (
              <>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 'var(--text-sm)' }}>
                  <Badge tone={found.testData ? 'warning' : 'success'}>{found.testData ? 'Test environment — sample data' : 'Live result'}</Badge>
                  <span>
                    From <strong>{result.verification.providerName}</strong>, fetched {when(found.fetchedAt)}
                    {found.reference && <span style={{ color: 'var(--text-muted)' }}> · request {found.reference}</span>}
                  </span>
                  {found.details.status && <Badge tone={statusTone(found.details.status)}>{statusLabel(found.details.status)}</Badge>}
                </div>
                {found.testData && (
                  <Banner tone="danger">
                    This answer comes from the provider's test environment: it is sample data, not this taxpayer's real record, and it cannot be saved.
                  </Banner>
                )}
                {found.notes.length > 0 && (
                  <Banner tone="attention">
                    <ul style={{ margin: 0, paddingLeft: 18 }}>{found.notes.map((n, i) => <li key={i}>{n}</li>)}</ul>
                  </Banner>
                )}
                <FetchedView found={found} gstin={result.gstin} />
                {found.missingFields.length > 0 && (
                  <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
                    Not provided by {result.verification.providerName}: {found.missingFields.join(', ')}. These show as "{NOT_PROVIDED}"; you can add them from the GST portal under "Review before saving".
                  </div>
                )}
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  {!found.testData && (result.savedRecord ? mayEdit : mayCreate) && (
                    <>
                      <Button size="sm" variant="primary" icon={<Save size={13} />} disabled={save.isPending} onClick={() => saveFetched(found, result)}>
                        {save.isPending ? 'Saving…' : result.savedRecord ? 'Update Record with these details' : 'Save Record'}
                      </Button>
                      <Button size="sm" variant="secondary" icon={<Edit3 size={13} />} disabled={save.isPending}
                              onClick={() => openFetchedForm(found, result.gstin, result.savedRecord, result.verification.providerName)}>Review before saving</Button>
                    </>
                  )}
                  <Button size="sm" variant="ghost" icon={<RefreshCw size={13} />} onClick={() => void lookup.refetch()}>Fetch again</Button>
                  <Button size="sm" variant="ghost" icon={<ExternalLink size={13} />} onClick={openPortal}>Verify on the GST Portal</Button>
                </div>
              </>
            )}

            {outcome.kind === 'NOT_FOUND' && (
              <Banner tone="warning">
                <strong>No registration found.</strong> {outcome.message} Check the number with the supplier, or on the GST portal.
              </Banner>
            )}
            {outcome.kind === 'ERROR' && (
              <Banner
                tone="warning"
                action={(outcome.code === 'AUTH_FAILED' || outcome.code === 'PROVIDER_MISCONFIGURED') && info?.isAdmin
                  ? <Button size="xs" variant="secondary" icon={<PlugZap size={12} />} disabled={checkConnection.isPending} onClick={() => checkConnection.mutate()}>Check connection</Button>
                  : undefined}
              >
                <strong>{LOOKUP_ERROR_TITLES[outcome.code] ?? 'The lookup failed'}.</strong> {outcome.message} Saved details were not changed.
              </Banner>
            )}
            {outcome.kind === 'MANUAL_ONLY' && (
              <Banner tone="info">
                <strong>Automatic lookup is not connected, so no taxpayer details were fetched.</strong> {result.verification.note ?? ''} {result.officialPortal.instructions}
              </Banner>
            )}
            {outcome.kind !== 'FOUND' && (
              <>
                <div style={{ fontSize: 'var(--text-sm)' }}>
                  {result.savedRecord
                    ? <>Already in your register: <strong>{result.savedRecord.legalName}</strong>, last checked {when(result.savedRecord.lookupTimestamp)} ({SOURCE_WORD[result.savedRecord.sourceProvider] ?? result.savedRecord.sourceProvider}). This is the saved record, not a live result.</>
                    : <>Not in your register yet.</>}
                </div>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  {outcome.kind === 'ERROR' && <Button size="sm" variant="secondary" icon={<RefreshCw size={13} />} onClick={() => void lookup.refetch()}>Try again</Button>}
                  <Button size="sm" variant="secondary" icon={<ExternalLink size={13} />} onClick={openPortal}>Verify on the GST Portal</Button>
                  {!result.savedRecord && mayCreate && (
                    <Button size="sm" variant={automated ? 'secondary' : 'primary'} icon={<Plus size={13} />} onClick={() => openForm(null, result.gstin)}>Enter details manually</Button>
                  )}
                  {result.savedRecord && mayEdit && (
                    <Button size="sm" variant="secondary" icon={<Edit3 size={13} />} onClick={() => openForm(result.savedRecord)}>Update Record</Button>
                  )}
                </div>
              </>
            )}
          </div>
        </Card>
      )}

      {/* ── The saved record ───────────────────────────────────────────── */}
      {shown && (
        <Card style={{ marginBottom: 'var(--sp-4)' }}>
          <div style={{ padding: 'var(--sp-4)', borderBottom: '1px solid var(--border-subtle)', display: 'flex', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
            <div style={{ minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <Badge tone="neutral">Saved in your register</Badge>
                <h2 style={{ fontSize: 'var(--text-lg)', fontWeight: 700, margin: 0, overflowWrap: 'anywhere' }}>{shown.legalName}</h2>
                <Badge tone={statusTone(shown.status)}>{statusLabel(shown.status)}</Badge>
                {shown.taxpayerType && <Badge tone="info">{shown.taxpayerType}</Badge>}
              </div>
              {shown.tradeName && <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-muted)', marginTop: 2 }}>Trade name: <strong>{shown.tradeName}</strong></div>}
              <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)', marginTop: 4 }}>
                <span style={{ fontFamily: 'var(--font-mono)', fontWeight: 600 }}>{shown.gstin}</span>
                {shown.gstinState && ` · ${shown.gstinState}`}
                {shown.pan && ` · PAN ${shown.pan}`}
                {' · '}Source: {SOURCE_WORD[shown.sourceProvider] ?? shown.sourceProvider}
                {shown.lookupTimestamp && ` · Last checked ${when(shown.lookupTimestamp)}`}
                {/* Apart from the check: a hand edit that keeps the source moves this, not the check time. */}
                {shown.updatedAt && ` · Last updated ${when(shown.updatedAt)}${shown.updatedByName ? ` by ${shown.updatedByName}` : ''}`}
              </div>
            </div>
            {mayEdit && <Button size="sm" variant="secondary" icon={<Edit3 size={13} />} onClick={() => openForm(shown)}>Update Record</Button>}
          </div>
          <div style={{ ...grid, gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', padding: 'var(--sp-4)' }}>
            <Section title="Registration">
              <Detail label="Registered on" value={shown.registrationDate ? formatDate(shown.registrationDate) : null} />
              <Detail label="Constitution" value={shown.constitutionOfBusiness} />
              <Detail label="Taxpayer type" value={shown.taxpayerType} />
              {shown.cancellationDate && <Detail label="Cancelled on" value={formatDate(shown.cancellationDate)} />}
              <Detail label="Aadhaar authenticated" value={YES_NO_WORD[shown.aadhaarAuthenticated] === NA ? null : YES_NO_WORD[shown.aadhaarAuthenticated]} />
              <Detail label="e-KYC verified" value={YES_NO_WORD[shown.ekycVerified] === NA ? null : YES_NO_WORD[shown.ekycVerified]} />
              <Detail label="e-Invoice enabled" value={YES_NO_WORD[shown.einvoiceStatus] === NA ? null : YES_NO_WORD[shown.einvoiceStatus]} />
              <Detail label="Filing frequency" value={shown.filingFrequency} />
              <Detail label="Last updated (GST)" value={shown.gstLastUpdated ? formatDate(shown.gstLastUpdated) : null} />
              <Detail label="Other trade names" value={shown.additionalTradeNames.join(', ')} />
              <Detail label="Core business activity" value={shown.coreBusinessActivity} />
              <Detail label="Nature of business" value={shown.natureOfBusiness.join(', ')} />
            </Section>
            <Section title="State jurisdiction">
              {STATE_PARTS.map(([k, label]) => <Detail key={k} label={label} value={shown.stateJurisdiction[k]} />)}
              {(shown.stateJurisdiction.text || shown.stateJurisdiction.code) && (
                <Detail label="As returned" value={[shown.stateJurisdiction.text, shown.stateJurisdiction.code && `(code ${shown.stateJurisdiction.code})`].filter(Boolean).join(' ')} />
              )}
            </Section>
            <Section title="Central jurisdiction">
              {CENTRAL_PARTS.map(([k, label]) => <Detail key={k} label={label} value={shown.centralJurisdiction[k]} />)}
              {(shown.centralJurisdiction.text || shown.centralJurisdiction.code) && (
                <Detail label="As returned" value={[shown.centralJurisdiction.text, shown.centralJurisdiction.code && `(code ${shown.centralJurisdiction.code})`].filter(Boolean).join(' ')} />
              )}
            </Section>
            <div style={{ ...panel, gridColumn: '1 / -1' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 700, fontSize: 'var(--text-sm)', marginBottom: 6 }}>
                <MapPin size={14} /> Principal place of business
              </div>
              <div style={{ fontSize: 'var(--text-sm)', color: formatAddress(shown.principalAddress) ? undefined : 'var(--text-faint)', overflowWrap: 'anywhere' }}>
                {formatAddress(shown.principalAddress) || NA}{shown.principalAddress.nature ? ` — ${shown.principalAddress.nature}` : ''}
              </div>
              <div style={{ fontWeight: 700, fontSize: 'var(--text-sm)', margin: '12px 0 6px' }}>
                Additional places of business ({shown.additionalAddresses.length})
              </div>
              {shown.additionalAddresses.length === 0
                ? <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-faint)' }}>None recorded</div>
                : (
                  <ol style={{ margin: 0, paddingLeft: 20, fontSize: 'var(--text-sm)' }}>
                    {shown.additionalAddresses.map((a, i) => <li key={i} style={{ overflowWrap: 'anywhere' }}>{formatAddress(a) || NA}{a.nature ? ` — ${a.nature}` : ''}</li>)}
                  </ol>
                )}
            </div>
            {shown.goodsAndServices.length > 0 && (
              <div style={{ ...panel, gridColumn: '1 / -1' }}>
                <div style={{ fontWeight: 700, fontSize: 'var(--text-sm)', marginBottom: 6 }}>Dealing in Goods and Services ({shown.goodsAndServices.length})</div>
                <GoodsTable rows={shown.goodsAndServices} />
              </div>
            )}
            <Section title="Special registration (LoA / LoP)">
              <Detail label="Valid from" value={shown.loaLopFrom ? formatDate(shown.loaLopFrom) : null} />
              <Detail label="Valid to" value={shown.loaLopTo ? formatDate(shown.loaLopTo) : null} />
            </Section>
          </div>
        </Card>
      )}

      {/* ── Saved register ─────────────────────────────────────────────── */}
      <Card>
        <div style={{ padding: 'var(--sp-4)', borderBottom: '1px solid var(--border-subtle)' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 12 }}>
            <div>
              <h3 style={{ margin: 0, fontSize: 'var(--text-md)', fontWeight: 700 }}>Saved GSTIN register ({register.data?.meta.total ?? 0})</h3>
              <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)', marginTop: 2 }}>
                {filtered ? 'Showing the records that match your filters. Export saves these records.' : 'Every saved taxpayer record.'}
              </div>
            </div>
            {mayExport && (
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <Button variant="secondary" size="sm" icon={<FileSpreadsheet size={13} />} onClick={() => exportRegister('xlsx')}>Export Excel</Button>
                <Button variant="secondary" size="sm" icon={<Download size={13} />} onClick={() => exportRegister('csv')}>Export CSV</Button>
                {filtered && <Button variant="ghost" size="sm" onClick={() => exportRegister('xlsx', true)}>Export all records</Button>}
              </div>
            )}
          </div>
          <div style={{ display: 'flex', gap: 8, marginTop: 'var(--sp-3)', flexWrap: 'wrap' }}>
            <Input placeholder="Search GSTIN, legal or trade name" aria-label="Search the register" value={search}
                   onChange={(e) => { setSearch(e.target.value); setPage(1); }} style={{ flex: '1 1 220px', minWidth: 0 }} />
            <Input placeholder="State (name or code)" aria-label="Filter by state" value={stateFilter}
                   onChange={(e) => { setStateFilter(e.target.value); setPage(1); }} style={{ flex: '0 1 170px', minWidth: 0 }} />
            <Select aria-label="Filter by status" value={statusFilter} onChange={(e) => { setStatusFilter(e.target.value); setPage(1); }}
                    style={{ flex: '0 1 160px' }} options={[{ value: '', label: 'All statuses' }, ...GSTIN_STATUS_OPTIONS]} />
          </div>
        </div>

        {register.isLoading ? <LoadingBlock label="Loading the register…" height={200} />
          : register.error ? <ErrorState error={register.error} onRetry={() => void register.refetch()} />
            : register.data?.data.length === 0 ? (
              <EmptyState icon={<Building2 size={32} />} title={filtered ? 'No record matches these filters' : 'No GSTIN saved yet'}
                          message={filtered ? 'Change or clear the filters.' : 'Search a GSTIN above, check the details, then press Save Record.'} />
            ) : (
              <>
                <div style={{ overflowX: 'auto' }}>
                  <table className="table" style={{ width: '100%', minWidth: 760 }}>
                    <thead>
                      <tr>
                        <th>GSTIN / UIN</th><th>Legal name</th><th>Trade name</th><th>State</th><th>Status</th>
                        <th>Registered on</th><th>Source</th><th>Last checked</th><th className="right">Action</th>
                      </tr>
                    </thead>
                    <tbody>
                      {register.data?.data.map((r) => (
                        <tr key={r.id}>
                          <td><span style={{ fontFamily: 'var(--font-mono)', fontWeight: 600 }}>{r.gstin}</span></td>
                          <td><div style={{ fontWeight: 600 }}>{r.legalName}</div>{r.taxpayerType && <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>{r.taxpayerType}</div>}</td>
                          <td>{r.tradeName || '—'}</td>
                          <td>{r.principalAddress.state || r.stateJurisdiction.state || r.gstinState || '—'}</td>
                          <td><Badge tone={statusTone(r.status)}>{statusLabel(r.status)}</Badge></td>
                          <td>{r.registrationDate ? formatDate(r.registrationDate) : '—'}</td>
                          <td style={{ fontSize: 'var(--text-xs)' }}>{SOURCE_WORD[r.sourceProvider] ?? r.sourceProvider}</td>
                          <td>{r.lookupTimestamp ? when(r.lookupTimestamp) : '—'}</td>
                          <td className="right">
                            <Button size="xs" variant="ghost" icon={<Eye size={12} />} onClick={() => { setSelected(r); window.scrollTo({ top: 0, behavior: 'smooth' }); }}>View</Button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {register.data?.meta && register.data.meta.totalPages > 1 && (
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: 'var(--sp-3) var(--sp-4)', borderTop: '1px solid var(--border-subtle)', gap: 8, flexWrap: 'wrap' }}>
                    <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
                      Page {register.data.meta.page} of {register.data.meta.totalPages} ({register.data.meta.total} records)
                    </span>
                    <div style={{ display: 'flex', gap: 6 }}>
                      <Button size="sm" variant="secondary" disabled={!register.data.meta.hasPrev} onClick={() => setPage((p) => Math.max(1, p - 1))}>Previous</Button>
                      <Button size="sm" variant="secondary" disabled={!register.data.meta.hasNext} onClick={() => setPage((p) => p + 1)}>Next</Button>
                    </div>
                  </div>
                )}
              </>
            )}
      </Card>

      {/* ── Save / Update form ─────────────────────────────────────────── */}
      <Modal
        open={modalOpen}
        onClose={() => { if (!save.isPending) setModalOpen(false); }}
        title={form.fetched ? `Review ${form.gstin} before saving` : editing ? `Update ${editing.gstin}` : 'Save GSTIN Record'}
        subtitle={form.fetched
          ? `Fetched from ${form.fetched.providerName} at ${when(form.fetched.fetchedAt)}. Change a value only if you know it is wrong; the change is recorded.`
          : 'Enter what the official GST portal shows. Leave a field empty if the portal does not show it.'}
        size="xl"
        busy={save.isPending}
        footer={
          <>
            <Button variant="secondary" onClick={() => setModalOpen(false)} disabled={save.isPending}>Cancel</Button>
            <Button variant="primary" onClick={submit} disabled={save.isPending}>
              {save.isPending ? 'Saving…' : editing ? 'Update Record' : 'Save Record'}
            </Button>
          </>
        }
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--sp-4)' }}>
          {formError && <div ref={formErrorRef}><Banner tone="danger">{formError}</Banner></div>}
          {form.fetched && editing && (
            <Banner tone="info">Saved values the source does not return (e.g. goods and services, Aadhaar, core business activity) are filled in from the saved record. The record is saved as this form shows it: a value you clear is cleared.</Banner>
          )}

          {!form.fetched && (
            <details style={{ ...panel, fontSize: 'var(--text-sm)' }}>
              <summary style={{ cursor: 'pointer', fontWeight: 600 }}>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><ClipboardPaste size={13} /> Optional: paste details copied from the portal</span>
              </summary>
              <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
                <Textarea rows={3} value={pasteText} onChange={(e) => setPasteText(e.target.value)} aria-label="Pasted portal details"
                          placeholder='{"lgnm": "...", "sts": "Active", "rgdt": "01/07/2017", ...}' style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-xs)' }} />
                <div><Button size="xs" variant="secondary" onClick={applyPaste} disabled={!pasteText.trim()}>Fill the form</Button></div>
                {pasteNote && <div style={{ color: 'var(--text-muted)' }}>{pasteNote}</div>}
              </div>
            </details>
          )}

          <div style={grid}>
            <Field label="GSTIN / UIN" required error={form.gstin && gstinProblem(form.gstin) ? gstinProblem(form.gstin)! : undefined}>
              <Input value={form.gstin} maxLength={20} disabled={Boolean(editing) || Boolean(form.fetched)} style={{ fontFamily: 'var(--font-mono)', fontWeight: 600 }}
                     onChange={(e) => set('gstin', e.target.value.toUpperCase())} />
            </Field>
            <Field label="GSTIN/UIN status" required>
              <Select value={form.status} onChange={(e) => set('status', e.target.value)} placeholder="Choose the status" options={[...GSTIN_STATUS_OPTIONS]} />
            </Field>
            {form.fetched ? (
              <Field label="Source"><Input value={form.fetched.providerName} disabled /></Field>
            ) : (
              <Field label="Source">
                <Select value={form.sourceProvider} onChange={(e) => set('sourceProvider', e.target.value as FormState['sourceProvider'])}
                        options={[
                          // Editing a saved record: keeping its source is not a new check, so its check time stays too.
                          ...(editing ? [{ value: 'UNCHANGED', label: `Keep: ${SOURCE_WORD[editing.sourceProvider] ?? editing.sourceProvider}${editing.lookupTimestamp ? `, checked ${when(editing.lookupTimestamp)}` : ''} (this edit is recorded)` }] : []),
                          { value: 'OFFICIAL_PORTAL', label: 'Read on the official GST portal now' },
                          { value: 'MANUAL_ENTRY', label: 'From a document (e.g. certificate)' },
                        ]} />
              </Field>
            )}
          </div>
          <div style={grid}>
            <Field label="Legal Name of Business" required><Input value={form.legalName} onChange={(e) => set('legalName', e.target.value)} /></Field>
            <Field label="Trade Name"><Input value={form.tradeName} onChange={(e) => set('tradeName', e.target.value)} /></Field>
          </div>
          <div style={grid}>
            <Field label="Effective Date of Registration"><Input type="date" value={form.registrationDate} onChange={(e) => set('registrationDate', e.target.value)} /></Field>
            <Field label="Constitution of Business"><Input value={form.constitutionOfBusiness} placeholder="e.g. Private Limited Company" onChange={(e) => set('constitutionOfBusiness', e.target.value)} /></Field>
            <Field label="Taxpayer Type">
              <Input value={form.taxpayerType} maxLength={200} list="gstin-taxpayer-types" placeholder="e.g. Regular" onChange={(e) => set('taxpayerType', e.target.value)} />
              <datalist id="gstin-taxpayer-types">{TAXPAYER_TYPES.map((t) => <option key={t} value={t} />)}</datalist>
            </Field>
            <Field label="Cancellation Date"><Input type="date" value={form.cancellationDate} onChange={(e) => set('cancellationDate', e.target.value)} /></Field>
            <Field label="Aadhaar Authenticated"><Select value={form.aadhaarAuthenticated} onChange={(e) => set('aadhaarAuthenticated', e.target.value)} options={[...YES_NO_OPTIONS]} /></Field>
            <Field label="e-KYC Verified"><Select value={form.ekycVerified} onChange={(e) => set('ekycVerified', e.target.value)} options={[...YES_NO_OPTIONS]} /></Field>
            <Field label="e-Invoice enabled"><Select value={form.einvoiceStatus} onChange={(e) => set('einvoiceStatus', e.target.value)} options={[...YES_NO_OPTIONS]} /></Field>
            <Field label="Return filing frequency"><Input value={form.filingFrequency} placeholder="e.g. MONTHLY" onChange={(e) => set('filingFrequency', e.target.value)} /></Field>
            <Field label="Registration last updated (GST)"><Input type="date" value={form.gstLastUpdated} onChange={(e) => set('gstLastUpdated', e.target.value)} /></Field>
          </div>
          <div style={grid}>
            <Field label="Nature of Core Business Activity"><Input value={form.coreBusinessActivity} placeholder="e.g. Service Provider and Others" onChange={(e) => set('coreBusinessActivity', e.target.value)} /></Field>
          </div>
          <div style={grid}>
            <Field label="Nature of Business Activities" hint="One per line"><Textarea rows={3} value={form.natureOfBusiness} onChange={(e) => set('natureOfBusiness', e.target.value)} /></Field>
            <Field label="Additional Trade Names" hint="One per line"><Textarea rows={3} value={form.additionalTradeNames} onChange={(e) => set('additionalTradeNames', e.target.value)} /></Field>
            <Field label="Dealing in Goods and Services" hint="One per line: HSN/SAC - Description (e.g. 8536 - Electrical switches)">
              <Textarea rows={3} value={form.goodsAndServices} onChange={(e) => set('goodsAndServices', e.target.value)} />
            </Field>
          </div>

          <div>
            <div style={{ fontWeight: 700, fontSize: 'var(--text-sm)', marginBottom: 6 }}>State jurisdiction</div>
            <div style={grid}>
              {STATE_PARTS.map(([k, label]) => (
                <Field key={k} label={label}><Input value={form.stateJurisdiction[k] ?? ''} onChange={(e) => setPart('stateJurisdiction', k, e.target.value)} /></Field>
              ))}
              <Field label="As returned by the source"><Input value={form.stateJurisdiction.text ?? ''} onChange={(e) => setPart('stateJurisdiction', 'text', e.target.value)} /></Field>
              <Field label="Code"><Input value={form.stateJurisdiction.code ?? ''} onChange={(e) => setPart('stateJurisdiction', 'code', e.target.value)} /></Field>
            </div>
          </div>
          <div>
            <div style={{ fontWeight: 700, fontSize: 'var(--text-sm)', marginBottom: 6 }}>Central jurisdiction</div>
            <div style={grid}>
              {CENTRAL_PARTS.map(([k, label]) => (
                <Field key={k} label={label}><Input value={form.centralJurisdiction[k] ?? ''} onChange={(e) => setPart('centralJurisdiction', k, e.target.value)} /></Field>
              ))}
              <Field label="As returned by the source"><Input value={form.centralJurisdiction.text ?? ''} onChange={(e) => setPart('centralJurisdiction', 'text', e.target.value)} /></Field>
              <Field label="Code"><Input value={form.centralJurisdiction.code ?? ''} onChange={(e) => setPart('centralJurisdiction', 'code', e.target.value)} /></Field>
            </div>
          </div>

          <div>
            <div style={{ fontWeight: 700, fontSize: 'var(--text-sm)', marginBottom: 6 }}>Principal place of business</div>
            <div style={grid}>
              {ADDRESS_PARTS.map(({ key, label }) => (
                <Field key={key} label={label}>
                  <Input value={form.principalAddress[key] ?? ''} maxLength={key === 'pincode' ? 6 : undefined}
                         onChange={(e) => setPart('principalAddress', key, key === 'pincode' ? e.target.value.replace(/\D/g, '') : e.target.value)} />
                </Field>
              ))}
            </div>
          </div>

          <div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6, gap: 8, flexWrap: 'wrap' }}>
              <div style={{ fontWeight: 700, fontSize: 'var(--text-sm)' }}>Additional places of business ({form.additionalAddresses.length})</div>
              <Button size="xs" variant="secondary" icon={<Plus size={12} />} onClick={() => set('additionalAddresses', [...form.additionalAddresses, {}])}>Add a place</Button>
            </div>
            {form.additionalAddresses.map((a, i) => (
              <div key={i} style={{ ...panel, marginBottom: 8 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                  <span style={{ fontWeight: 600, fontSize: 'var(--text-sm)' }}>Place {i + 1}</span>
                  <Button size="xs" variant="ghost" icon={<Trash2 size={12} />} aria-label={`Remove place ${i + 1}`}
                          onClick={() => set('additionalAddresses', form.additionalAddresses.filter((_, j) => j !== i))}>Remove</Button>
                </div>
                <div style={grid}>
                  {ADDRESS_PARTS.map(({ key, label }) => (
                    <Field key={key} label={label}>
                      <Input value={a[key] ?? ''} maxLength={key === 'pincode' ? 6 : undefined}
                             onChange={(e) => setPlace(i, key, key === 'pincode' ? e.target.value.replace(/\D/g, '') : e.target.value)} />
                    </Field>
                  ))}
                </div>
              </div>
            ))}
          </div>

          <div>
            <div style={{ fontWeight: 700, fontSize: 'var(--text-sm)', marginBottom: 6 }}>Special registration (LoA / LoP)</div>
            <div style={grid}>
              <Field label="Valid from"><Input type="date" value={form.loaLopFrom} onChange={(e) => set('loaLopFrom', e.target.value)} /></Field>
              <Field label="Valid to"><Input type="date" value={form.loaLopTo} onChange={(e) => set('loaLopTo', e.target.value)} /></Field>
            </div>
          </div>
          {editing && !form.fetched && (
            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
              Saving replaces the stored details with this form: a field you empty is cleared. If someone else changed this record after you opened it, the save is refused and you are asked to reload.
            </div>
          )}
        </div>
      </Modal>
    </>
  );
}
