/**
 * GSTIN Lookup & Taxpayer Register.
 *
 * Professional, clutter-free single-screen workflow:
 * 1. Search GSTIN — format validation & check character verification, followed by live provider lookup.
 * 2. Auto Entry — automatically populates form from connected provider response.
 * 3. Enter Details Manually — opens a clean form prefilled with GSTIN, State, and PAN.
 *
 * Technical provider credentials and diagnostics are housed in the Admin Provider Settings Modal.
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Search, ExternalLink, Download, FileSpreadsheet, Building2, MapPin, Plus, Edit3, Eye, Trash2,
  ClipboardPaste, RefreshCw, Save, Settings, Sparkles, X,
} from 'lucide-react';
import { api, qs, ApiError, type PageMeta } from '../../lib/api';
import { PageHeader } from '../../layout/AppShell';
import {
  Button, Card, Input, Badge, LoadingBlock, EmptyState, ErrorState, Modal, Field, Select, Textarea, Banner,
} from '../../components/ui';
import { StatTile } from '../../components/KpiCard';
import { DateRangeFilter } from '../../components/FilterBar';
import { HelpStrip } from '../../components/simple';
import { useToast } from '../../components/Toast';
import { useAuth } from '../../lib/auth';
import { useDownload } from '../../lib/useDownload';
import { formatDate } from '../../lib/format';
import {
  gstinProblem, normalizeGstin, readPortalDetails, NOTHING_READABLE, formatAddress, statusLabel, statusTone,
  goodsLines, overlayFetched, providerBadge, jurisdictionOfficeChanged, stateNameFromCode,
  GSTIN_STATUS_OPTIONS, YES_NO_OPTIONS, TAXPAYER_TYPES, ADDRESS_PARTS, NOT_PROVIDED, LOOKUP_ERROR_TITLES,
  type GstinAddress, type GoodsOrService, type Jurisdiction, type LookupOutcome, type FetchedKey,
  type ProviderInfo, type ConnectionCheckResult, type GstinSummary,
} from '../../lib/gstin';
import { WorkflowTracker, type WorkflowStep } from './WorkflowTracker';
import { ProviderSettingsModal } from './ProviderSettingsModal';

export interface GstinRecord {
  id: number;
  gstin: string;
  kind: 'REGULAR' | 'SPECIAL' | null;
  gstinState: string | null;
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

interface FormState {
  gstin: string;
  legalName: string;
  tradeName: string;
  status: string;
  registrationDate: string;
  constitutionOfBusiness: string;
  taxpayerType: string;
  cancellationDate: string;
  aadhaarAuthenticated: string;
  ekycVerified: string;
  coreBusinessActivity: string;
  natureOfBusiness: string;
  additionalTradeNames: string;
  goodsAndServices: string;
  stateJurisdiction: Record<string, string>;
  centralJurisdiction: Record<string, string>;
  principalAddress: GstinAddress;
  additionalAddresses: GstinAddress[];
  loaLopFrom: string;
  loaLopTo: string;
  einvoiceStatus: string;
  filingFrequency: string;
  gstLastUpdated: string;
  sourceProvider: 'OFFICIAL_PORTAL' | 'MANUAL_ENTRY' | 'UNCHANGED';
  fetched: { lookupId: string; providerName: string; fetchedAt: string; provided: FetchedKey[] } | null;
}

const emptyRecord = (gstin: string): GstinRecord => {
  const norm = normalizeGstin(gstin);
  const stateCode = norm.length >= 2 ? norm.slice(0, 2) : '';
  const pan = norm.length >= 12 ? norm.slice(2, 12) : null;
  const stateName = stateCode ? stateNameFromCode(stateCode) : '';

  return {
    id: 0,
    gstin: norm,
    kind: 'REGULAR',
    gstinState: stateName,
    pan,
    legalName: '',
    tradeName: '',
    registrationDate: null,
    constitutionOfBusiness: '',
    status: '',
    taxpayerType: 'Regular',
    cancellationDate: null,
    aadhaarAuthenticated: 'NOT_AVAILABLE',
    ekycVerified: 'NOT_AVAILABLE',
    coreBusinessActivity: '',
    natureOfBusiness: [],
    goodsAndServices: [],
    additionalTradeNames: [],
    stateJurisdiction: stateName ? { state: stateName } : {},
    centralJurisdiction: {},
    principalAddress: stateName ? { state: stateName } : {},
    additionalAddresses: [],
    loaLopFrom: null,
    loaLopTo: null,
    einvoiceStatus: 'NOT_AVAILABLE',
    filingFrequency: '',
    gstLastUpdated: null,
    sourceProvider: 'OFFICIAL_PORTAL',
    sourceReference: null,
    lookupTimestamp: null,
    createdAt: null,
    createdByName: null,
    updatedAt: null,
    updatedByName: null,
  };
};

const formFromRecord = (r: GstinRecord): FormState => ({
  gstin: r.gstin,
  legalName: r.legalName,
  tradeName: r.tradeName,
  status: r.status,
  registrationDate: r.registrationDate ?? '',
  constitutionOfBusiness: r.constitutionOfBusiness,
  taxpayerType: r.taxpayerType || 'Regular',
  cancellationDate: r.cancellationDate ?? '',
  aadhaarAuthenticated: r.aadhaarAuthenticated,
  ekycVerified: r.ekycVerified,
  coreBusinessActivity: r.coreBusinessActivity,
  natureOfBusiness: r.natureOfBusiness.join('\n'),
  additionalTradeNames: r.additionalTradeNames.join('\n'),
  goodsAndServices: goodsLines(r.goodsAndServices),
  stateJurisdiction: { ...(r.stateJurisdiction as Record<string, string>) },
  centralJurisdiction: { ...(r.centralJurisdiction as Record<string, string>) },
  principalAddress: { ...r.principalAddress },
  additionalAddresses: r.additionalAddresses.map((a) => ({ ...a })),
  loaLopFrom: r.loaLopFrom ?? '',
  loaLopTo: r.loaLopTo ?? '',
  einvoiceStatus: r.einvoiceStatus,
  filingFrequency: r.filingFrequency,
  gstLastUpdated: r.gstLastUpdated ?? '',
  sourceProvider: r.id ? 'UNCHANGED' : 'OFFICIAL_PORTAL',
  fetched: null,
});

const lines = (s: string) => s.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
const NA = 'Not available';
const YES_NO_WORD: Record<string, string> = { YES: 'Yes', NO: 'No', NOT_AVAILABLE: NA };
const SOURCE_WORD: Record<string, string> = {
  OFFICIAL_PORTAL: 'Official GST portal (checked by person)',
  MANUAL_ENTRY: 'Manual entry from certificate / doc',
  CLEARTAX: 'ClearTax GST API (automatic)',
  SANDBOX: 'Sandbox GST API (automatic)',
};
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' }) : '');

const SOURCE_FILTER_OPTIONS = [
  { value: '', label: 'All Sources' },
  { value: 'AUTO', label: 'Auto-fetched (API)' },
  { value: 'OFFICIAL_PORTAL', label: 'Official Portal' },
  { value: 'MANUAL_ENTRY', label: 'Manual Entry' },
];

const FORM_LABELS: Record<string, string> = {
  gstin: 'GSTIN / UIN',
  legalName: 'Legal Name of Business',
  tradeName: 'Trade Name',
  status: 'GSTIN/UIN status',
  registrationDate: 'Effective Date of Registration',
  constitutionOfBusiness: 'Constitution of Business',
  taxpayerType: 'Taxpayer Type',
  cancellationDate: 'Cancellation Date',
  aadhaarAuthenticated: 'Aadhaar Authenticated',
  ekycVerified: 'e-KYC Verified',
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
  gstLastUpdated: 'Registration Last Updated',
  sourceProvider: 'Source',
};

const fieldLabel = (path: string) => {
  const [head, ...rest] = path.split('.');
  const part = rest.map((p) => (/^\d+$/.test(p) ? `place ${Number(p) + 1}` : p)).join(', ');
  return `${FORM_LABELS[head ?? ''] ?? head}${part ? ` (${part})` : ''}`;
};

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
  const [providerSettingsOpen, setProviderSettingsOpen] = useState(false);
  const [editing, setEditing] = useState<GstinRecord | null>(null);
  const [form, setForm] = useState<FormState>(formFromRecord(emptyRecord('')));
  const [formError, setFormError] = useState<string | null>(null);
  const formErrorRef = useRef<HTMLDivElement>(null);
  useEffect(() => { if (formError) formErrorRef.current?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' }); }, [formError]);
  const [pasteText, setPasteText] = useState('');
  const [pasteNote, setPasteNote] = useState<string | null>(null);
  const saving = useRef(false);

  const [search, setSearch] = useState('');
  const [stateFilter, setStateFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [sourceFilter, setSourceFilter] = useState('');
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [sortBy, setSortBy] = useState('lookupTimestamp');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');
  const [page, setPage] = useState(1);
  const pageSize = 15;

  const inputProblem = inputGstin ? gstinProblem(inputGstin) : null;
  const isInputValid = Boolean(inputGstin && !inputProblem);

  // Summary counts query
  const summary = useQuery({
    queryKey: ['gstin-summary'],
    queryFn: () => api.get<GstinSummary>('/gstin/summary'),
    staleTime: 30_000,
  });

  // Provider status query
  const providerInfo = useQuery({
    queryKey: ['gstin-provider'],
    queryFn: () => api.get<ProviderInfo>('/gstin/provider'),
    staleTime: 15_000,
    refetchOnWindowFocus: true,
    retry: false,
  });
  const info = providerInfo.data ?? null;

  // Single lookup query
  const lookup = useQuery({
    queryKey: ['gstin-lookup', activeGstin],
    queryFn: () => api.get<LookupResponse>(`/gstin/lookup/${activeGstin}`),
    enabled: Boolean(activeGstin),
    staleTime: Infinity,
    gcTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    retry: false,
  });

  const result = lookup.data && lookup.data.gstin === activeGstin ? lookup.data : null;
  const outcome = result?.verification.outcome ?? null;
  const found: Found | null = outcome?.kind === 'FOUND' ? outcome : null;

  // Register list query
  const filters = {
    search: search.trim() || undefined,
    state: stateFilter.trim() || undefined,
    status: statusFilter || undefined,
    source: sourceFilter || undefined,
    dateFrom: dateFrom || undefined,
    dateTo: dateTo || undefined,
    sortBy: sortBy !== 'lookupTimestamp' ? sortBy : undefined,
    sortDir: sortDir !== 'desc' || sortBy !== 'lookupTimestamp' ? sortDir : undefined,
  };
  const filtered = Boolean(filters.search || filters.state || filters.status || filters.source || filters.dateFrom || filters.dateTo);
  const clearRegisterFilters = () => {
    setSearch('');
    setStateFilter('');
    setStatusFilter('');
    setSourceFilter('');
    setDateFrom('');
    setDateTo('');
    setSortBy('lookupTimestamp');
    setSortDir('desc');
    setPage(1);
  };
  const register = useQuery({
    queryKey: ['gstin-records', filters, page],
    queryFn: () => api.getWithMeta<GstinRecord[], PageMeta>(`/gstin/records${qs({ ...filters, page, pageSize })}`),
  });

  // Check connection mutation
  const [checkResult, setCheckResult] = useState<ConnectionCheckResult | null>(null);
  const checkConnection = useMutation({
    mutationFn: () => api.post<ConnectionCheckResult>('/gstin/provider/check', {}),
    onSuccess: async (r) => {
      setCheckResult(r);
      void providerInfo.refetch();
      if (r.ok) {
        toast.success('Connection verified', r.message);
      } else {
        toast.error('Connection test failed', r.message);
      }
    },
    onError: (err) => {
      toast.fromError(err, 'Could not check the provider connection');
    },
  });

  const badge = providerBadge(info);

  // Save record mutation
  const save = useMutation({
    mutationFn: (payload: Record<string, unknown>) => api.post<SaveResult>('/gstin/records', payload),
    onSuccess: (saved) => {
      setSelected(saved);
      void queryClient.invalidateQueries({ queryKey: ['gstin-records'] });
      void queryClient.invalidateQueries({ queryKey: ['gstin-summary'] });
      queryClient.setQueryData<LookupResponse>(['gstin-lookup', saved.gstin], (old) => (old ? { ...old, savedRecord: saved } : old));
      setModalOpen(false);
      if (saved.outcome === 'CREATED') toast.success('Saved to taxpayer database', `${saved.gstin} · ${saved.legalName}`);
      else if (saved.outcome === 'UPDATED') toast.success('Record updated', `${saved.gstin}: ${saved.changedFields.length} field(s) changed.`);
      else if (saved.rechecked === false) toast.info('Nothing changed', `${saved.gstin}: no field changed.`);
      else toast.info('Nothing changed', `${saved.gstin} was already up to date.`);
    },
    onError: (err) => {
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
    if (g === activeGstin) void lookup.refetch();
    else setActiveGstin(g);
  };

  const clearSearch = () => {
    setInputGstin('');
    setActiveGstin(null);
    setSelected(null);
  };

  const openPortal = () => window.open('https://services.gst.gov.in/services/searchtp/', '_blank', 'noopener,noreferrer');

  const openForm = (record: GstinRecord | null, gstin = '') => {
    setEditing(record);
    const initialGstin = gstin || inputGstin || '';
    setForm(formFromRecord(record ?? emptyRecord(initialGstin)));
    setFormError(null);
    setPasteText('');
    setPasteNote(null);
    setModalOpen(true);
  };

  const enterManually = () => {
    if (result?.savedRecord) {
      openForm(result.savedRecord);
    } else {
      openForm(null, activeGstin || inputGstin || '');
    }
  };

  const openFetchedForm = (f: Found, gstin: string, saved: GstinRecord | null, providerName: string) => {
    const merged = overlayFetched(saved ?? emptyRecord(gstin), f.details, f.provided) as GstinRecord;
    setEditing(saved);
    setForm({
      ...formFromRecord(merged),
      fetched: { lookupId: f.lookupId, providerName, fetchedAt: f.fetchedAt, provided: f.provided },
    });
    setFormError(!f.details.legalName ? 'The source did not return the legal name: type it, then save.'
      : !f.details.status ? `The source's status "${f.details.statusText ?? ''}" is not one the register knows: choose the status, then save.`
        : null);
    setPasteText('');
    setPasteNote(null);
    setModalOpen(true);
  };

  const saveFetched = (f: Found, data: LookupResponse) => {
    if (saving.current) return;
    if (!f.details.legalName || !f.details.status) {
      openFetchedForm(f, data.gstin, data.savedRecord, data.verification.providerName);
      return;
    }
    saving.current = true;
    const d = f.details;
    save.mutate({
      gstin: data.gstin,
      lookupId: f.lookupId,
      ...Object.fromEntries(f.provided.filter((k) => k !== 'statusText').map((k) => [k, d[k]])),
      legalName: d.legalName,
      status: d.status,
      ...(data.savedRecord ? { expectedUpdatedAt: data.savedRecord.updatedAt } : { expectNew: true }),
    });
  };

  const handleAutoEntry = () => {
    if (!isInputValid) return;
    const g = normalizeGstin(inputGstin);
    if (found && g === result?.gstin) {
      openFetchedForm(found, result.gstin, result.savedRecord, result.verification.providerName);
    } else {
      runSearch();
    }
  };

  const applyPaste = () => {
    let read: ReturnType<typeof readPortalDetails>;
    try {
      read = readPortalDetails(pasteText);
    } catch (err) {
      setPasteNote(err instanceof Error && err.message === NOTHING_READABLE
        ? 'Nothing in the pasted text is a taxpayer detail this screen can read. Copy the details from the official GST portal, or type them into the form.'
        : 'That is not portal data this screen can read. Type the details into the form instead.');
      return;
    }
    const { gstin, fields, missing, notes, unknownStatus } = read;
    const formGstin = normalizeGstin(form.gstin);
    if (gstin && formGstin && gstin !== formGstin) {
      setPasteNote(`These details are about ${gstin}, not ${formGstin}, so nothing was filled in.`);
      return;
    }
    setForm((f) => {
      const next: FormState = { ...f };
      if (gstin && !normalizeGstin(f.gstin)) next.gstin = gstin;
      for (const k of ['legalName', 'tradeName', 'taxpayerType', 'registrationDate', 'constitutionOfBusiness', 'cancellationDate',
        'aadhaarAuthenticated', 'ekycVerified', 'coreBusinessActivity', 'einvoiceStatus', 'filingFrequency', 'gstLastUpdated'] as const) {
        if (k in fields) next[k] = fields[k] ?? '';
      }
      if (fields.status) next.status = fields.status;
      else if (unknownStatus) next.status = '';
      if (fields.natureOfBusiness) next.natureOfBusiness = fields.natureOfBusiness.join('\n');
      for (const k of ['stateJurisdiction', 'centralJurisdiction'] as const) {
        const pasted = fields[k];
        if (pasted) next[k] = jurisdictionOfficeChanged(f[k], pasted) ? { ...pasted } as Record<string, string> : { ...f[k], ...pasted } as Record<string, string>;
      }
      if (fields.principalAddress) next.principalAddress = fields.principalAddress;
      if (fields.additionalAddresses) next.additionalAddresses = fields.additionalAddresses;
      next.sourceProvider = 'OFFICIAL_PORTAL';
      return next;
    });
    const said = [...(missing.length ? [`Not in pasted details: ${missing.join(', ')}.`] : []), ...notes];
    setPasteNote(`${said.length ? `Filled from paste. ${said.join(' ')}` : 'Filled every field from pasted details.'} Source: Official GST Portal.`);
  };

  const submit = () => {
    if (saving.current) return;
    const problem = gstinProblem(form.gstin);
    if (problem) { setFormError(`GSTIN: ${problem}`); return; }
    if (!form.legalName.trim()) { setFormError('Type the Legal Name of Business.'); return; }
    if (!form.status) { setFormError('Choose the GSTIN status.'); return; }
    const pins = [form.principalAddress, ...form.additionalAddresses].map((a) => a.pincode ?? '').filter(Boolean);
    if (pins.some((p) => !/^[1-9][0-9]{5}$/.test(p))) { setFormError('A PIN code must be 6 digits.'); return; }
    setFormError(null);
    saving.current = true;
    save.mutate({
      gstin: normalizeGstin(form.gstin),
      legalName: form.legalName,
      tradeName: form.tradeName,
      status: form.status,
      registrationDate: form.registrationDate || null,
      constitutionOfBusiness: form.constitutionOfBusiness,
      taxpayerType: form.taxpayerType,
      cancellationDate: form.cancellationDate || null,
      aadhaarAuthenticated: form.aadhaarAuthenticated,
      ekycVerified: form.ekycVerified,
      coreBusinessActivity: form.coreBusinessActivity,
      natureOfBusiness: lines(form.natureOfBusiness),
      additionalTradeNames: lines(form.additionalTradeNames),
      goodsAndServices: lines(form.goodsAndServices),
      stateJurisdiction: form.stateJurisdiction,
      centralJurisdiction: form.centralJurisdiction,
      principalAddress: form.principalAddress,
      additionalAddresses: form.additionalAddresses,
      loaLopFrom: form.loaLopFrom || null,
      loaLopTo: form.loaLopTo || null,
      einvoiceStatus: form.einvoiceStatus,
      filingFrequency: form.filingFrequency,
      gstLastUpdated: form.gstLastUpdated || null,
      ...(form.fetched
        ? { lookupId: form.fetched.lookupId, ...(editing ? { replace: true, expectedUpdatedAt: editing.updatedAt } : { expectNew: true }) }
        : { sourceProvider: form.sourceProvider, ...(editing ? { replace: true, expectedUpdatedAt: editing.updatedAt } : { expectNew: true }) }),
    });
  };

  const exportRegister = (format: 'xlsx' | 'csv', all = false) =>
    void download(`/gstin/export${qs({ format, ...(all ? {} : filters) })}`, `zolex-gstin-taxpayer-register.${format}`, 'Could not export the GSTIN register');

  const shown: GstinRecord | null = selected ?? result?.savedRecord ?? null;
  const set = <K extends keyof FormState>(k: K, v: FormState[K]) => setForm((f) => ({ ...f, [k]: v }));
  const setPart = (k: 'stateJurisdiction' | 'centralJurisdiction' | 'principalAddress', part: string, v: string) =>
    setForm((f) => ({ ...f, [k]: { ...f[k], [part]: v } }));
  const setPlace = (i: number, part: keyof GstinAddress, v: string) =>
    setForm((f) => ({ ...f, additionalAddresses: f.additionalAddresses.map((a, j) => (j === i ? { ...a, [part]: v } : a)) }));

  const isConnected = info?.verificationState === 'CONNECTED';

  // Dynamic workflow tracker calculation
  const workflowSteps: WorkflowStep[] = useMemo(() => {
    const hasInput = Boolean(inputGstin);
    const hasValidFormat = hasInput && !inputProblem;
    const hasFetched = Boolean(found);
    const isSaved = Boolean(result?.savedRecord || selected);
    const inRegister = isSaved || Boolean(register.data?.data.some((r) => r.gstin === (activeGstin || shown?.gstin)));

    return [
      {
        id: '1',
        number: 1,
        label: 'GSTIN Entered',
        description: hasInput ? inputGstin : 'Enter 15-char GSTIN',
        state: hasInput ? 'completed' : 'pending',
      },
      {
        id: '2',
        number: 2,
        label: 'Format Validated',
        description: !hasInput ? 'Awaiting GSTIN' : hasValidFormat ? 'Checksum & State Valid' : 'Invalid GSTIN',
        state: !hasInput ? 'pending' : hasValidFormat ? 'completed' : 'blocked',
      },
      {
        id: '3',
        number: 3,
        label: 'Data Source',
        description: hasFetched
          ? `Fetched (${result?.verification.providerName})`
          : outcome?.kind === 'NOT_FOUND'
            ? 'No registration found'
            : outcome?.kind === 'ERROR'
              ? 'Provider API error'
              : outcome?.kind === 'NOT_PERMITTED'
                ? 'Automatic lookup not available to you'
                : modalOpen
                ? 'Manual entry selected'
                : isConnected
                  ? 'Ready for lookup'
                  : 'Manual entry required',
        state: hasFetched ? 'completed' : modalOpen ? 'in_progress' : outcome?.kind === 'NOT_FOUND' || outcome?.kind === 'ERROR' ? 'blocked' : 'pending',
      },
      {
        id: '4',
        number: 4,
        label: 'Details Reviewed',
        description: modalOpen ? 'Reviewing in form' : shown || found ? 'Details verified' : 'Review before saving',
        state: modalOpen ? 'in_progress' : shown || found ? 'completed' : 'pending',
      },
      {
        id: '5',
        number: 5,
        label: 'Record Saved',
        description: save.isPending ? 'Saving to database…' : isSaved ? 'Saved in database' : 'Pending save',
        state: save.isPending ? 'in_progress' : isSaved ? 'completed' : 'pending',
      },
      {
        id: '6',
        number: 6,
        label: 'In Register',
        description: inRegister ? 'Available in register' : 'Pending registration',
        state: inRegister ? 'completed' : 'pending',
      },
    ];
  }, [inputGstin, inputProblem, found, outcome, modalOpen, isConnected, shown, save.isPending, result, selected, register.data, activeGstin]);

  return (
    <>
      <PageHeader
        title="GSTIN Lookup"
        subtitle="Verify taxpayer details and maintain your taxpayer register"
        breadcrumbs={[{ label: 'GSTIN Lookup' }]}
        actions={
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
            <Badge tone={badge.tone}>{badge.label}</Badge>
            <Button variant="secondary" size="sm" icon={<ExternalLink size={14} />} onClick={openPortal}>
              Open GST Portal
            </Button>
            {info?.isAdmin && (
              <Button
                variant="secondary"
                size="sm"
                icon={<Settings size={14} />}
                onClick={() => setProviderSettingsOpen(true)}
              >
                Provider Settings
              </Button>
            )}
            {mayCreate && (
              <Button variant="primary" size="sm" icon={<Plus size={14} />} onClick={enterManually}>
                Enter Details Manually
              </Button>
            )}
          </div>
        }
      />

      <HelpStrip>
        Verify suppliers and customers with the GST system. Enter a 15-character GSTIN to auto-fetch details from an authorized provider or enter verified information manually from the official GST portal.
      </HelpStrip>

      {/* ── Summary Cards (Real Database Counts) ─────────────────────── */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 'var(--sp-3)', marginBottom: 'var(--sp-4)' }}>
        <StatTile
          label="Total Saved Taxpayers"
          value={String(summary.data?.totalRecords ?? register.data?.meta.total ?? 0)}
          tone="default"
          sub="Records in database"
        />
        <StatTile
          label="Auto-Fetched (Provider)"
          value={String(summary.data?.autoFetchedCount ?? 0)}
          tone="success"
          sub="Live provider API"
        />
        <StatTile
          label="Manually Entered"
          value={String(summary.data?.manualEntryCount ?? 0)}
          tone="info"
          sub="Verified portal records"
        />
        <StatTile
          label="Active Registrations"
          value={String(summary.data?.activeCount ?? 0)}
          tone="default"
          sub="Compliant taxpayers"
        />
      </div>

      {/* ── Unobtrusive Not Connected Notice ─────────────────────────── */}
      {info && !isConnected && (
        <div style={{ marginBottom: 'var(--sp-4)' }}>
          <Banner
            tone="info"
            action={
              <div style={{ display: 'flex', gap: 8 }}>
                {info.isAdmin && (
                  <Button size="xs" variant="secondary" icon={<Settings size={12} />} onClick={() => setProviderSettingsOpen(true)}>
                    Configure Provider
                  </Button>
                )}
                <Button size="xs" variant="secondary" icon={<ExternalLink size={12} />} onClick={openPortal}>
                  GST Portal
                </Button>
              </div>
            }
          >
            <strong>Automatic lookup is not connected.</strong> You can enter verified details manually using the form below or ask an administrator to connect an authorized provider.
          </Banner>
        </div>
      )}

      {/* ── Primary Action Card ───────────────────────────────────────── */}
      <Card style={{ marginBottom: 'var(--sp-4)' }}>
        <div style={{ padding: 'var(--sp-4)', display: 'flex', flexDirection: 'column', gap: 'var(--sp-3)' }}>
          <div style={{ display: 'flex', gap: 'var(--sp-3)', flexWrap: 'wrap', alignItems: 'flex-end' }}>
            <div style={{ flex: '1 1 320px', minWidth: 0 }}>
              <Field
                label="GSTIN / UIN"
                hint="15 alphanumeric characters (e.g., 27AAPFU0939F1ZV)"
                error={inputProblem ?? undefined}
              >
                <Input
                  value={inputGstin}
                  maxLength={15}
                  aria-label="GSTIN or UIN"
                  placeholder="27AAPFU0939F1ZV"
                  onChange={(e) => setInputGstin(e.target.value.toUpperCase().replace(/[^0-9A-Z]/g, ''))}
                  onKeyDown={(e) => { if (e.key === 'Enter') runSearch(); }}
                  style={{ fontFamily: 'var(--font-mono)', fontWeight: 700, fontSize: 'var(--text-md)', letterSpacing: '0.05em' }}
                />
              </Field>
            </div>

            <div style={{ display: 'flex', gap: 8 }}>
              <Button
                variant="primary"
                icon={<Search size={14} />}
                onClick={runSearch}
                disabled={!isInputValid || lookup.isFetching}
              >
                {lookup.isFetching ? 'Searching…' : 'Search GSTIN'}
              </Button>
              <Button
                variant="secondary"
                icon={<X size={14} />}
                onClick={clearSearch}
                disabled={!inputGstin && !activeGstin && !selected}
              >
                Clear
              </Button>
            </div>
          </div>

          {/* Quick Action Buttons */}
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center', paddingTop: 6, borderTop: '1px solid var(--border-subtle)' }}>
            <Button
              variant="secondary"
              size="sm"
              icon={<Sparkles size={14} style={{ color: isConnected ? '#10b981' : undefined }} />}
              onClick={handleAutoEntry}
              disabled={!isInputValid || !isConnected || lookup.isFetching}
              title={!isConnected ? 'Connect a provider in Provider Settings to enable Auto Entry' : 'Auto-populate form from connected provider'}
            >
              Auto Entry {isConnected ? '' : '(Provider Required)'}
            </Button>

            {mayCreate && (
              <Button
                variant="secondary"
                size="sm"
                icon={<Plus size={14} />}
                onClick={enterManually}
              >
                Enter Details Manually
              </Button>
            )}

            <Button
              variant="ghost"
              size="sm"
              icon={<ExternalLink size={14} />}
              onClick={openPortal}
            >
              Verify on Official GST Portal
            </Button>
          </div>

          {/* Status Pills */}
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center', paddingTop: 4 }}>
            <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)', fontWeight: 600 }}>Format Status:</span>
            {!inputGstin ? (
              <Badge tone="neutral">Empty</Badge>
            ) : isInputValid ? (
              <Badge tone="success">Valid Checksum (Base-36 OK)</Badge>
            ) : (
              <Badge tone="danger">Invalid: {inputProblem}</Badge>
            )}

            <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)', fontWeight: 600, marginLeft: 8 }}>Verification:</span>
            {found ? (
              <Badge tone="success">Verified (Live API)</Badge>
            ) : result?.savedRecord ? (
              <Badge tone="info">Saved in Register</Badge>
            ) : outcome?.kind === 'NOT_FOUND' ? (
              <Badge tone="danger">No Registration Found</Badge>
            ) : outcome?.kind === 'ERROR' ? (
              <Badge tone="warning">Provider Error</Badge>
            ) : outcome?.kind === 'MANUAL_ONLY' ? (
              <Badge tone="neutral">Provider Not Connected — Manual Entry Required</Badge>
            ) : outcome?.kind === 'NOT_PERMITTED' ? (
              <Badge tone="neutral">Automatic Lookup Not Available to You</Badge>
            ) : (
              <Badge tone="neutral">Awaiting Search</Badge>
            )}
          </div>
        </div>
      </Card>

      {/* ── Workflow & Completion Tracker ────────────────────────────── */}
      <WorkflowTracker steps={workflowSteps} />

      {/* ── Loading / Error ───────────────────────────────────────────── */}
      {lookup.isFetching && (
        <Card style={{ marginBottom: 'var(--sp-4)' }}>
          <LoadingBlock label="Connecting to provider and fetching verified taxpayer details…" height={110} />
        </Card>
      )}

      {lookup.error && !lookup.isFetching && (
        <Card style={{ marginBottom: 'var(--sp-4)' }}>
          <ErrorState error={lookup.error} onRetry={() => void lookup.refetch()} />
        </Card>
      )}

      {/* ── Search Outcome Banner / Data ─────────────────────────────── */}
      {result && outcome && !lookup.isFetching && (
        <Card style={{ marginBottom: 'var(--sp-4)' }}>
          <div style={{ padding: 'var(--sp-4)', display: 'flex', flexDirection: 'column', gap: 'var(--sp-3)' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <span style={{ fontSize: 'var(--text-sm)', color: 'var(--text-muted)' }}>Search Result for:</span>
              <span style={{ fontSize: 'var(--text-lg)', fontWeight: 700, fontFamily: 'var(--font-mono)' }}>{result.gstin}</span>
              <Badge tone="success">Format Valid</Badge>
              {result.structure && <Badge tone="info">{result.structure.stateName} ({result.structure.stateCode})</Badge>}
              {result.structure?.pan && <Badge tone="neutral">PAN: {result.structure.pan} ({result.structure.panEntityType})</Badge>}
            </div>

            {found && (
              <>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 'var(--text-sm)' }}>
                  <Badge tone={found.testData ? 'warning' : 'success'}>
                    {found.testData ? 'Test environment — sample data' : 'Live Verified Result'}
                  </Badge>
                  <span>
                    Provider: <strong>{result.verification.providerName}</strong>, fetched {when(found.fetchedAt)}
                    {found.reference && <span style={{ color: 'var(--text-muted)' }}> · ref {found.reference}</span>}
                  </span>
                  {found.details.status && <Badge tone={statusTone(found.details.status)}>{statusLabel(found.details.status)}</Badge>}
                </div>

                {found.testData && (
                  <Banner tone="danger">
                    This answer comes from the provider test environment: sample data cannot be saved to production register.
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
                    Not provided by {result.verification.providerName}: {found.missingFields.join(', ')}.
                  </div>
                )}

                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8 }}>
                  {!found.testData && (result.savedRecord ? mayEdit : mayCreate) && (
                    <>
                      <Button size="sm" variant="primary" icon={<Save size={13} />} disabled={save.isPending} onClick={() => saveFetched(found, result)}>
                        {save.isPending ? 'Saving…' : result.savedRecord ? 'Update Saved Record' : 'Save Record to Database'}
                      </Button>
                      <Button
                        size="sm"
                        variant="secondary"
                        icon={<Edit3 size={13} />}
                        disabled={save.isPending}
                        onClick={() => openFetchedForm(found, result.gstin, result.savedRecord, result.verification.providerName)}
                      >
                        Review & Edit Before Saving
                      </Button>
                    </>
                  )}
                  <Button size="sm" variant="ghost" icon={<RefreshCw size={13} />} onClick={() => void lookup.refetch()}>
                    Fetch Again
                  </Button>
                  <Button size="sm" variant="ghost" icon={<ExternalLink size={13} />} onClick={openPortal}>
                    Verify on GST Portal
                  </Button>
                </div>
              </>
            )}

            {outcome.kind === 'NOT_FOUND' && (
              <Banner tone="warning">
                <strong>No registration found on GST system.</strong> {outcome.message} Please check the number or verify directly on the official GST portal.
              </Banner>
            )}

            {outcome.kind === 'ERROR' && (
              <Banner
                tone="warning"
                action={info?.isAdmin ? (
                  <Button size="xs" variant="secondary" icon={<Settings size={12} />} onClick={() => setProviderSettingsOpen(true)}>
                    Provider Diagnostics
                  </Button>
                ) : undefined}
              >
                <strong>{LOOKUP_ERROR_TITLES[outcome.code] ?? 'Lookup Failed'}.</strong> {outcome.message}
              </Banner>
            )}

            {outcome.kind === 'MANUAL_ONLY' && (
              <Banner tone="info">
                <strong>Automatic lookup is not connected.</strong> {result.officialPortal.instructions}
              </Banner>
            )}

            {outcome.kind === 'NOT_PERMITTED' && (
              <Banner tone="info">{outcome.message} {result.officialPortal.instructions}</Banner>
            )}

            {outcome.kind !== 'FOUND' && (
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 4 }}>
                <Button size="sm" variant="secondary" icon={<ExternalLink size={13} />} onClick={openPortal}>
                  Open GST Portal
                </Button>
                {mayCreate && !result.savedRecord && (
                  <Button size="sm" variant="primary" icon={<Plus size={13} />} onClick={() => openForm(null, result.gstin)}>
                    Enter Details Manually
                  </Button>
                )}
                {mayEdit && result.savedRecord && (
                  <Button size="sm" variant="secondary" icon={<Edit3 size={13} />} onClick={() => openForm(result.savedRecord)}>
                    Update Saved Record
                  </Button>
                )}
              </div>
            )}
          </div>
        </Card>
      )}

      {/* ── Currently Selected / Active Record Details ───────────────── */}
      {shown && (
        <Card style={{ marginBottom: 'var(--sp-4)' }}>
          <div style={{ padding: 'var(--sp-4)', borderBottom: '1px solid var(--border-subtle)', display: 'flex', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
            <div style={{ minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <Badge tone="neutral">Saved Taxpayer Record</Badge>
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
                {shown.lookupTimestamp && ` · Verified ${when(shown.lookupTimestamp)}`}
                {shown.updatedAt && ` · Last updated ${when(shown.updatedAt)}${shown.updatedByName ? ` by ${shown.updatedByName}` : ''}`}
              </div>
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              {mayEdit && <Button size="sm" variant="secondary" icon={<Edit3 size={13} />} onClick={() => openForm(shown)}>Edit Record</Button>}
              <Button size="sm" variant="ghost" icon={<X size={13} />} onClick={() => setSelected(null)}>Close View</Button>
            </div>
          </div>

          <div style={{ ...grid, gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', padding: 'var(--sp-4)' }}>
            <Section title="Registration Details">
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

            <Section title="State Jurisdiction">
              {STATE_PARTS.map(([k, label]) => <Detail key={k} label={label} value={shown.stateJurisdiction[k]} />)}
              {(shown.stateJurisdiction.text || shown.stateJurisdiction.code) && (
                <Detail label="As returned" value={[shown.stateJurisdiction.text, shown.stateJurisdiction.code && `(code ${shown.stateJurisdiction.code})`].filter(Boolean).join(' ')} />
              )}
            </Section>

            <Section title="Central Jurisdiction">
              {CENTRAL_PARTS.map(([k, label]) => <Detail key={k} label={label} value={shown.centralJurisdiction[k]} />)}
              {(shown.centralJurisdiction.text || shown.centralJurisdiction.code) && (
                <Detail label="As returned" value={[shown.centralJurisdiction.text, shown.centralJurisdiction.code && `(code ${shown.centralJurisdiction.code})`].filter(Boolean).join(' ')} />
              )}
            </Section>

            <div style={{ ...panel, gridColumn: '1 / -1' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 700, fontSize: 'var(--text-sm)', marginBottom: 6 }}>
                <MapPin size={14} /> Principal Place of Business
              </div>
              <div style={{ fontSize: 'var(--text-sm)', color: formatAddress(shown.principalAddress) ? undefined : 'var(--text-faint)', overflowWrap: 'anywhere' }}>
                {formatAddress(shown.principalAddress) || NA}{shown.principalAddress.nature ? ` — ${shown.principalAddress.nature}` : ''}
              </div>
              <div style={{ fontWeight: 700, fontSize: 'var(--text-sm)', margin: '12px 0 6px' }}>
                Additional Places of Business ({shown.additionalAddresses.length})
              </div>
              {shown.additionalAddresses.length === 0 ? (
                <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-faint)' }}>None recorded</div>
              ) : (
                <ol style={{ margin: 0, paddingLeft: 20, fontSize: 'var(--text-sm)' }}>
                  {shown.additionalAddresses.map((a, i) => (
                    <li key={i} style={{ overflowWrap: 'anywhere' }}>{formatAddress(a) || NA}{a.nature ? ` — ${a.nature}` : ''}</li>
                  ))}
                </ol>
              )}
            </div>

            {shown.goodsAndServices.length > 0 && (
              <div style={{ ...panel, gridColumn: '1 / -1' }}>
                <div style={{ fontWeight: 700, fontSize: 'var(--text-sm)', marginBottom: 6 }}>Dealing in Goods and Services ({shown.goodsAndServices.length})</div>
                <GoodsTable rows={shown.goodsAndServices} />
              </div>
            )}
          </div>
        </Card>
      )}

      {/* ── Saved Taxpayer Register ───────────────────────────────────── */}
      <Card>
        <div style={{ padding: 'var(--sp-4)', borderBottom: '1px solid var(--border-subtle)' }}>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 12 }}>
            <div>
              <h3 style={{ margin: 0, fontSize: 'var(--text-md)', fontWeight: 700 }}>
                Saved Taxpayer Register ({register.data?.meta.total ?? 0})
              </h3>
              <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)', marginTop: 2 }}>
                {filtered ? 'Filtered register view. Export saves matching records.' : 'Authoritative verified taxpayer records.'}
              </div>
            </div>

            {mayExport && (
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <Button variant="secondary" size="sm" icon={<FileSpreadsheet size={13} />} onClick={() => exportRegister('xlsx')}>
                  Export Excel
                </Button>
                <Button variant="secondary" size="sm" icon={<Download size={13} />} onClick={() => exportRegister('csv')}>
                  Export CSV
                </Button>
                {filtered && (
                  <Button variant="ghost" size="sm" onClick={() => exportRegister('xlsx', true)}>
                    Export All Records
                  </Button>
                )}
              </div>
            )}
          </div>

          <div style={{ display: 'flex', gap: 8, marginTop: 'var(--sp-3)', flexWrap: 'wrap', alignItems: 'center' }}>
            <DateRangeFilter
              dateFrom={dateFrom || undefined}
              dateTo={dateTo || undefined}
              onApply={(from, to) => { setDateFrom(from ?? ''); setDateTo(to ?? ''); setPage(1); }}
            />
            <Input
              placeholder="Search GSTIN, legal or trade name"
              aria-label="Search the register"
              value={search}
              onChange={(e) => { setSearch(e.target.value); setPage(1); }}
              style={{ flex: '1 1 200px', minWidth: 0 }}
            />
            <Input
              placeholder="State (name or code)"
              aria-label="Filter by state"
              value={stateFilter}
              onChange={(e) => { setStateFilter(e.target.value); setPage(1); }}
              style={{ flex: '0 1 150px', minWidth: 0 }}
            />
            <Select
              aria-label="Filter by status"
              value={statusFilter}
              onChange={(e) => { setStatusFilter(e.target.value); setPage(1); }}
              style={{ flex: '0 1 150px' }}
              options={[{ value: '', label: 'All Statuses' }, ...GSTIN_STATUS_OPTIONS]}
            />
            <Select
              aria-label="Filter by source"
              value={sourceFilter}
              onChange={(e) => { setSourceFilter(e.target.value); setPage(1); }}
              style={{ flex: '0 1 150px' }}
              options={SOURCE_FILTER_OPTIONS}
            />
            <Select
              aria-label="Sort GSTIN records"
              value={sortBy}
              onChange={(e) => { setSortBy(e.target.value); setPage(1); }}
              style={{ flex: '0 1 150px' }}
              options={[
                { value: 'lookupTimestamp', label: 'Sort: Lookup Date' },
                { value: 'gstin', label: 'Sort: GSTIN' },
                { value: 'legalName', label: 'Sort: Legal Name' },
                { value: 'status', label: 'Sort: Status' },
              ]}
            />
            <Button variant="secondary" size="sm" onClick={() => { setSortDir((d) => (d === 'asc' ? 'desc' : 'asc')); setPage(1); }}>
              {sortDir === 'asc' ? 'Asc' : 'Desc'}
            </Button>
            {filtered && (
              <Button variant="ghost" size="sm" icon={<X size={13} />} onClick={clearRegisterFilters}>
                Clear all
              </Button>
            )}
          </div>
        </div>

        {register.isLoading ? (
          <LoadingBlock label="Loading taxpayer register…" height={200} />
        ) : register.error ? (
          <ErrorState error={register.error} onRetry={() => void register.refetch()} />
        ) : register.data?.data.length === 0 ? (
          <EmptyState
            icon={<Building2 size={32} />}
            title={filtered ? 'No taxpayer matches these filters' : 'Taxpayer register is empty'}
            message={filtered ? 'Try clearing or modifying your filter criteria.' : 'Search a GSTIN above, verify details, and save to database.'}
          />
        ) : (
          <>
            <div style={{ overflowX: 'auto' }}>
              <table className="table" style={{ width: '100%', minWidth: 800 }}>
                <thead>
                  <tr>
                    <th>GSTIN / UIN</th>
                    <th>Legal Name</th>
                    <th>Trade Name</th>
                    <th>State</th>
                    <th>Status</th>
                    <th>Source</th>
                    <th>Last Verified</th>
                    <th className="right">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {register.data?.data.map((r) => (
                    <tr key={r.id}>
                      <td>
                        <span style={{ fontFamily: 'var(--font-mono)', fontWeight: 700 }}>{r.gstin}</span>
                        {r.pan && <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>PAN: {r.pan}</div>}
                      </td>
                      <td>
                        <div style={{ fontWeight: 600 }}>{r.legalName}</div>
                        {r.taxpayerType && <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>{r.taxpayerType}</div>}
                      </td>
                      <td>{r.tradeName || '—'}</td>
                      <td>{r.principalAddress.state || r.stateJurisdiction.state || r.gstinState || '—'}</td>
                      <td>
                        <Badge tone={statusTone(r.status)}>{statusLabel(r.status)}</Badge>
                      </td>
                      <td>
                        <Badge tone={r.sourceProvider === 'CLEARTAX' || r.sourceProvider === 'SANDBOX' ? 'success' : 'neutral'}>
                          {r.sourceProvider === 'CLEARTAX' ? 'ClearTax API' : r.sourceProvider === 'SANDBOX' ? 'Sandbox API' : r.sourceProvider === 'OFFICIAL_PORTAL' ? 'Official Portal' : 'Manual Entry'}
                        </Badge>
                      </td>
                      <td style={{ fontSize: 'var(--text-xs)' }}>
                        {r.lookupTimestamp ? when(r.lookupTimestamp) : '—'}
                      </td>
                      <td className="right">
                        <div style={{ display: 'inline-flex', gap: 4 }}>
                          <Button
                            size="xs"
                            variant="ghost"
                            icon={<Eye size={12} />}
                            onClick={() => { setSelected(r); window.scrollTo({ top: 0, behavior: 'smooth' }); }}
                          >
                            View
                          </Button>
                          {mayEdit && (
                            <Button
                              size="xs"
                              variant="secondary"
                              icon={<Edit3 size={12} />}
                              onClick={() => openForm(r)}
                            >
                              Edit
                            </Button>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {register.data?.meta && register.data.meta.totalPages > 1 && (
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: 'var(--sp-3) var(--sp-4)', borderTop: '1px solid var(--border-subtle)', gap: 8, flexWrap: 'wrap' }}>
                <span style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
                  Page {register.data.meta.page} of {register.data.meta.totalPages} ({register.data.meta.total} total taxpayers)
                </span>
                <div style={{ display: 'flex', gap: 6 }}>
                  <Button size="sm" variant="secondary" disabled={!register.data.meta.hasPrev} onClick={() => setPage((p) => Math.max(1, p - 1))}>
                    Previous
                  </Button>
                  <Button size="sm" variant="secondary" disabled={!register.data.meta.hasNext} onClick={() => setPage((p) => p + 1)}>
                    Next
                  </Button>
                </div>
              </div>
            )}
          </>
        )}
      </Card>

      {/* ── Grouped Taxpayer Form Modal ──────────────────────────────── */}
      <Modal
        open={modalOpen}
        onClose={() => { if (!save.isPending) setModalOpen(false); }}
        title={form.fetched ? `Review Taxpayer: ${form.gstin}` : editing ? `Update Taxpayer: ${editing.gstin}` : 'Enter Taxpayer Details'}
        subtitle={form.fetched
          ? `Auto-populated from ${form.fetched.providerName} at ${when(form.fetched.fetchedAt)}. Fields with badges indicate source data.`
          : 'Enter details verified from the official GST portal or registration certificate.'}
        size="xl"
        busy={save.isPending}
        footer={
          <div style={{ display: 'flex', justifyContent: 'space-between', width: '100%', alignItems: 'center' }}>
            <div>
              {form.fetched ? (
                <Badge tone="success">Source: {form.fetched.providerName} (Auto-filled)</Badge>
              ) : (
                <Badge tone="info">Source: {form.sourceProvider === 'OFFICIAL_PORTAL' ? 'Official GST Portal' : 'Manual Entry'}</Badge>
              )}
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              <Button variant="secondary" onClick={() => setModalOpen(false)} disabled={save.isPending}>
                Cancel
              </Button>
              <Button variant="primary" icon={<Save size={14} />} onClick={submit} disabled={save.isPending}>
                {save.isPending ? 'Saving…' : editing ? 'Update Taxpayer' : 'Save to Database'}
              </Button>
            </div>
          </div>
        }
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--sp-4)' }}>
          {formError && <div ref={formErrorRef}><Banner tone="danger">{formError}</Banner></div>}

          {!form.fetched && (
            <details style={{ ...panel, fontSize: 'var(--text-sm)' }}>
              <summary style={{ cursor: 'pointer', fontWeight: 600 }}>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <ClipboardPaste size={13} /> Optional: Quick-paste portal JSON response
                </span>
              </summary>
              <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
                <Textarea
                  rows={3}
                  value={pasteText}
                  onChange={(e) => setPasteText(e.target.value)}
                  placeholder='{"lgnm": "COMPANY NAME", "sts": "Active", "rgdt": "01/07/2017", ...}'
                  style={{ fontFamily: 'var(--font-mono)', fontSize: 'var(--text-xs)' }}
                />
                <div>
                  <Button size="xs" variant="secondary" onClick={applyPaste} disabled={!pasteText.trim()}>
                    Parse & Populate Form
                  </Button>
                </div>
                {pasteNote && <div style={{ color: 'var(--text-muted)', fontSize: 'var(--text-xs)' }}>{pasteNote}</div>}
              </div>
            </details>
          )}

          {/* Group 1: Identity & Structure */}
          <div style={{ border: '1px solid var(--border-subtle)', borderRadius: 8, padding: 'var(--sp-3)' }}>
            <div style={{ fontWeight: 700, fontSize: 'var(--text-sm)', marginBottom: 8, color: 'var(--text-primary)', display: 'flex', justifyContent: 'space-between' }}>
              <span>1. Identity & Organization</span>
              {form.fetched && <Badge tone="success">Auto-filled</Badge>}
            </div>
            <div style={grid}>
              <Field label="GSTIN / UIN" required error={form.gstin && gstinProblem(form.gstin) ? gstinProblem(form.gstin)! : undefined}>
                <Input
                  value={form.gstin}
                  maxLength={15}
                  disabled={Boolean(editing) || Boolean(form.fetched)}
                  style={{ fontFamily: 'var(--font-mono)', fontWeight: 700 }}
                  onChange={(e) => set('gstin', e.target.value.toUpperCase())}
                />
              </Field>

              <Field label="Legal Name of Business" required>
                <Input value={form.legalName} onChange={(e) => set('legalName', e.target.value)} />
              </Field>

              <Field label="Trade Name">
                <Input value={form.tradeName} onChange={(e) => set('tradeName', e.target.value)} />
              </Field>

              <Field label="Taxpayer Type">
                <Input
                  value={form.taxpayerType}
                  maxLength={200}
                  list="gstin-taxpayer-types"
                  placeholder="e.g. Regular"
                  onChange={(e) => set('taxpayerType', e.target.value)}
                />
                <datalist id="gstin-taxpayer-types">{TAXPAYER_TYPES.map((t) => <option key={t} value={t} />)}</datalist>
              </Field>

              <Field label="Constitution of Business">
                <Input
                  value={form.constitutionOfBusiness}
                  placeholder="e.g. Private Limited Company"
                  onChange={(e) => set('constitutionOfBusiness', e.target.value)}
                />
              </Field>

              <Field label="Source Reference">
                {form.fetched ? (
                  <Input value={form.fetched.providerName} disabled />
                ) : (
                  <Select
                    value={form.sourceProvider}
                    onChange={(e) => set('sourceProvider', e.target.value as FormState['sourceProvider'])}
                    options={[
                      ...(editing ? [{ value: 'UNCHANGED', label: `Keep: ${SOURCE_WORD[editing.sourceProvider] ?? editing.sourceProvider}` }] : []),
                      { value: 'OFFICIAL_PORTAL', label: 'Official GST Portal' },
                      { value: 'MANUAL_ENTRY', label: 'Manual Entry (Certificate)' },
                    ]}
                  />
                )}
              </Field>
            </div>
          </div>

          {/* Group 2: Registration Details */}
          <div style={{ border: '1px solid var(--border-subtle)', borderRadius: 8, padding: 'var(--sp-3)' }}>
            <div style={{ fontWeight: 700, fontSize: 'var(--text-sm)', marginBottom: 8, color: 'var(--text-primary)' }}>
              2. Registration & Status
            </div>
            <div style={grid}>
              <Field label="GSTIN Status" required>
                <Select value={form.status} onChange={(e) => set('status', e.target.value)} placeholder="Choose status" options={[...GSTIN_STATUS_OPTIONS]} />
              </Field>

              <Field label="Effective Registration Date">
                <Input type="date" value={form.registrationDate} onChange={(e) => set('registrationDate', e.target.value)} />
              </Field>

              <Field label="Cancellation Date">
                <Input type="date" value={form.cancellationDate} onChange={(e) => set('cancellationDate', e.target.value)} />
              </Field>

              <Field label="Return Filing Frequency">
                <Input value={form.filingFrequency} placeholder="e.g. MONTHLY" onChange={(e) => set('filingFrequency', e.target.value)} />
              </Field>

              <Field label="Registration Last Updated (GST)">
                <Input type="date" value={form.gstLastUpdated} onChange={(e) => set('gstLastUpdated', e.target.value)} />
              </Field>
            </div>
          </div>

          {/* Group 3: Principal Place of Business */}
          <div style={{ border: '1px solid var(--border-subtle)', borderRadius: 8, padding: 'var(--sp-3)' }}>
            <div style={{ fontWeight: 700, fontSize: 'var(--text-sm)', marginBottom: 8, color: 'var(--text-primary)' }}>
              3. Principal Place of Business
            </div>
            <div style={grid}>
              {ADDRESS_PARTS.map(({ key, label }) => (
                <Field key={key} label={label}>
                  <Input
                    value={form.principalAddress[key] ?? ''}
                    maxLength={key === 'pincode' ? 6 : undefined}
                    onChange={(e) => setPart('principalAddress', key, key === 'pincode' ? e.target.value.replace(/\D/g, '') : e.target.value)}
                  />
                </Field>
              ))}
            </div>
          </div>

          {/* Group 4: Business Information & Goods/Services */}
          <div style={{ border: '1px solid var(--border-subtle)', borderRadius: 8, padding: 'var(--sp-3)' }}>
            <div style={{ fontWeight: 700, fontSize: 'var(--text-sm)', marginBottom: 8, color: 'var(--text-primary)' }}>
              4. Business Activities & Commodities
            </div>
            <div style={grid}>
              <Field label="Nature of Core Business Activity">
                <Input value={form.coreBusinessActivity} placeholder="e.g. Manufacturer, Trader" onChange={(e) => set('coreBusinessActivity', e.target.value)} />
              </Field>
            </div>
            <div style={{ ...grid, marginTop: 8 }}>
              <Field label="Nature of Business Activities" hint="One per line">
                <Textarea rows={3} value={form.natureOfBusiness} onChange={(e) => set('natureOfBusiness', e.target.value)} />
              </Field>
              <Field label="Additional Trade Names" hint="One per line">
                <Textarea rows={3} value={form.additionalTradeNames} onChange={(e) => set('additionalTradeNames', e.target.value)} />
              </Field>
              <Field label="Goods & Services (HSN/SAC)" hint="e.g. 8536 - Electrical switches">
                <Textarea rows={3} value={form.goodsAndServices} onChange={(e) => set('goodsAndServices', e.target.value)} />
              </Field>
            </div>
          </div>

          {/* Group 5: Jurisdictions */}
          <div style={{ border: '1px solid var(--border-subtle)', borderRadius: 8, padding: 'var(--sp-3)' }}>
            <div style={{ fontWeight: 700, fontSize: 'var(--text-sm)', marginBottom: 8, color: 'var(--text-primary)' }}>
              5. Tax Jurisdictions
            </div>
            <div style={{ fontWeight: 600, fontSize: 'var(--text-xs)', color: 'var(--text-muted)', marginBottom: 4 }}>State Jurisdiction</div>
            <div style={grid}>
              {STATE_PARTS.map(([k, label]) => (
                <Field key={k} label={label}>
                  <Input value={form.stateJurisdiction[k] ?? ''} onChange={(e) => setPart('stateJurisdiction', k, e.target.value)} />
                </Field>
              ))}
              <Field label="Source Text">
                <Input value={form.stateJurisdiction.text ?? ''} onChange={(e) => setPart('stateJurisdiction', 'text', e.target.value)} />
              </Field>
              <Field label="Code">
                <Input value={form.stateJurisdiction.code ?? ''} onChange={(e) => setPart('stateJurisdiction', 'code', e.target.value)} />
              </Field>
            </div>

            <div style={{ fontWeight: 600, fontSize: 'var(--text-xs)', color: 'var(--text-muted)', margin: '12px 0 4px' }}>Central Jurisdiction</div>
            <div style={grid}>
              {CENTRAL_PARTS.map(([k, label]) => (
                <Field key={k} label={label}>
                  <Input value={form.centralJurisdiction[k] ?? ''} onChange={(e) => setPart('centralJurisdiction', k, e.target.value)} />
                </Field>
              ))}
              <Field label="Source Text">
                <Input value={form.centralJurisdiction.text ?? ''} onChange={(e) => setPart('centralJurisdiction', 'text', e.target.value)} />
              </Field>
              <Field label="Code">
                <Input value={form.centralJurisdiction.code ?? ''} onChange={(e) => setPart('centralJurisdiction', 'code', e.target.value)} />
              </Field>
            </div>
          </div>

          {/* Group 6: Compliance & Additional Locations */}
          <div style={{ border: '1px solid var(--border-subtle)', borderRadius: 8, padding: 'var(--sp-3)' }}>
            <div style={{ fontWeight: 700, fontSize: 'var(--text-sm)', marginBottom: 8, color: 'var(--text-primary)' }}>
              6. Compliance Verification & Flags
            </div>
            <div style={grid}>
              <Field label="Aadhaar Authenticated">
                <Select value={form.aadhaarAuthenticated} onChange={(e) => set('aadhaarAuthenticated', e.target.value)} options={[...YES_NO_OPTIONS]} />
              </Field>
              <Field label="e-KYC Verified">
                <Select value={form.ekycVerified} onChange={(e) => set('ekycVerified', e.target.value)} options={[...YES_NO_OPTIONS]} />
              </Field>
              <Field label="e-Invoice Enabled">
                <Select value={form.einvoiceStatus} onChange={(e) => set('einvoiceStatus', e.target.value)} options={[...YES_NO_OPTIONS]} />
              </Field>
              <Field label="LoA / LoP Valid From">
                <Input type="date" value={form.loaLopFrom} onChange={(e) => set('loaLopFrom', e.target.value)} />
              </Field>
              <Field label="LoA / LoP Valid To">
                <Input type="date" value={form.loaLopTo} onChange={(e) => set('loaLopTo', e.target.value)} />
              </Field>
            </div>

            {/* Additional places of business */}
            <div style={{ marginTop: 12 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                <span style={{ fontWeight: 600, fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
                  Additional Places of Business ({form.additionalAddresses.length})
                </span>
                <Button size="xs" variant="secondary" icon={<Plus size={12} />} onClick={() => set('additionalAddresses', [...form.additionalAddresses, {}])}>
                  Add Place
                </Button>
              </div>
              {form.additionalAddresses.map((a, i) => (
                <div key={i} style={{ ...panel, marginBottom: 8 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
                    <span style={{ fontWeight: 600, fontSize: 'var(--text-sm)' }}>Place {i + 1}</span>
                    <Button size="xs" variant="ghost" icon={<Trash2 size={12} />} onClick={() => set('additionalAddresses', form.additionalAddresses.filter((_, j) => j !== i))}>
                      Remove
                    </Button>
                  </div>
                  <div style={grid}>
                    {ADDRESS_PARTS.map(({ key, label }) => (
                      <Field key={key} label={label}>
                        <Input
                          value={a[key] ?? ''}
                          maxLength={key === 'pincode' ? 6 : undefined}
                          onChange={(e) => setPlace(i, key, key === 'pincode' ? e.target.value.replace(/\D/g, '') : e.target.value)}
                        />
                      </Field>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>
      </Modal>

      {/* ── Admin Provider Settings Modal ────────────────────────────── */}
      <ProviderSettingsModal
        open={providerSettingsOpen}
        onClose={() => setProviderSettingsOpen(false)}
        info={info}
        onCheck={() => checkConnection.mutate()}
        checking={checkConnection.isPending}
        result={checkResult}
      />
    </>
  );
}
