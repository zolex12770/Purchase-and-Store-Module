/**
 * GSTIN Lookup & Taxpayer Register.
 *
 * 1. Type a GSTIN/UIN: its format and check character are checked here and on the server, and
 *    the register says whether it is already saved. A correct format is NOT proof that the
 *    GSTIN is registered: there is no open API for that, so the screen opens the official GST
 *    portal, where the user reads the details (the portal's CAPTCHA is never bypassed).
 * 2. "Save Record" stores what the user read on the portal (or on the supplier's certificate)
 *    in a structured form: one row per GSTIN; saving again updates it. Nothing is pre-filled
 *    that the source did not state (no assumed Active status, taxpayer type or jurisdiction).
 * 3. The saved register: search, state and status filters, pages, and Excel / CSV exports of
 *    the filtered or the whole register.
 */
import { useRef, useState } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Search, ExternalLink, Download, FileSpreadsheet, Building2, MapPin, Plus, Edit3, Eye, Trash2, ClipboardPaste,
} from 'lucide-react';
import { api, qs, type PageMeta } from '../../lib/api';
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
  gstinProblem, normalizeGstin, readPortalDetails, formatAddress, statusLabel, statusTone,
  GSTIN_STATUS_OPTIONS, YES_NO_OPTIONS, TAXPAYER_TYPES, ADDRESS_PARTS, type GstinAddress,
} from '../../lib/gstin';

export interface GstinRecord {
  id: number;
  gstin: string;
  kind: 'REGULAR' | 'SPECIAL' | null;
  gstinState: string | null;
  legalName: string;
  tradeName: string;
  registrationDate: string | null;
  constitutionOfBusiness: string;
  status: string;
  taxpayerType: string;
  cancellationDate: string | null;
  aadhaarAuthenticated: string;
  ekycVerified: string;
  natureOfBusiness: string[];
  goodsAndServices: string[];
  additionalTradeNames: string[];
  stateJurisdiction: Record<string, string>;
  centralJurisdiction: Record<string, string>;
  principalAddress: GstinAddress;
  additionalAddresses: GstinAddress[];
  loaLopFrom: string | null;
  loaLopTo: string | null;
  sourceProvider: string;
  lookupTimestamp: string | null;
  createdAt: string | null;
  createdByName: string | null;
  updatedAt: string | null;
  updatedByName: string | null;
}
type SaveResult = GstinRecord & { outcome: 'CREATED' | 'UPDATED' | 'UNCHANGED'; changedFields: string[] };

interface LookupResponse {
  gstin: string;
  formatValid: boolean;
  formatNote: string;
  structure: { kind: 'REGULAR' | 'SPECIAL'; stateCode: string; stateName: string; pan: string | null; panEntityType: string } | null;
  verification: {
    provider: string; providerName: string; automated: boolean; note: string | null;
    outcome: { kind: 'FOUND' | 'NOT_FOUND' | 'MANUAL_ONLY' | 'ERROR'; message?: string };
  };
  officialPortal: { searchUrl: string; portalName: string; instructions: string };
  savedRecord: GstinRecord | null;
}

/** The form: lists as one entry per line. */
interface FormState {
  gstin: string; legalName: string; tradeName: string; status: string; registrationDate: string;
  constitutionOfBusiness: string; taxpayerType: string; cancellationDate: string;
  aadhaarAuthenticated: string; ekycVerified: string;
  natureOfBusiness: string; additionalTradeNames: string; goodsAndServices: string;
  stateJurisdiction: Record<string, string>; centralJurisdiction: Record<string, string>;
  principalAddress: GstinAddress; additionalAddresses: GstinAddress[];
  loaLopFrom: string; loaLopTo: string; sourceProvider: 'OFFICIAL_PORTAL' | 'MANUAL_ENTRY';
}
const emptyForm = (gstin: string): FormState => ({
  gstin, legalName: '', tradeName: '', status: '', registrationDate: '', constitutionOfBusiness: '', taxpayerType: '',
  cancellationDate: '', aadhaarAuthenticated: 'NOT_AVAILABLE', ekycVerified: 'NOT_AVAILABLE',
  natureOfBusiness: '', additionalTradeNames: '', goodsAndServices: '',
  stateJurisdiction: {}, centralJurisdiction: {}, principalAddress: {}, additionalAddresses: [],
  loaLopFrom: '', loaLopTo: '', sourceProvider: 'OFFICIAL_PORTAL',
});
const formFromRecord = (r: GstinRecord): FormState => ({
  gstin: r.gstin, legalName: r.legalName, tradeName: r.tradeName, status: r.status,
  registrationDate: r.registrationDate ?? '', constitutionOfBusiness: r.constitutionOfBusiness, taxpayerType: r.taxpayerType,
  cancellationDate: r.cancellationDate ?? '', aadhaarAuthenticated: r.aadhaarAuthenticated, ekycVerified: r.ekycVerified,
  natureOfBusiness: r.natureOfBusiness.join('\n'), additionalTradeNames: r.additionalTradeNames.join('\n'),
  goodsAndServices: r.goodsAndServices.join('\n'),
  stateJurisdiction: { ...r.stateJurisdiction }, centralJurisdiction: { ...r.centralJurisdiction },
  principalAddress: { ...r.principalAddress }, additionalAddresses: r.additionalAddresses.map((a) => ({ ...a })),
  loaLopFrom: r.loaLopFrom ?? '', loaLopTo: r.loaLopTo ?? '',
  sourceProvider: r.sourceProvider === 'MANUAL_ENTRY' ? 'MANUAL_ENTRY' : 'OFFICIAL_PORTAL',
});
const lines = (s: string) => s.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);

const NA = 'Not available';
const YES_NO_WORD: Record<string, string> = { YES: 'Yes', NO: 'No', NOT_AVAILABLE: NA };
const SOURCE_WORD: Record<string, string> = {
  OFFICIAL_PORTAL: 'Official GST portal (checked by a person)', MANUAL_ENTRY: 'Entered from a document',
};
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' }) : '');
const grid = { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))', gap: 'var(--sp-3)' } as const;
const panel = { padding: 'var(--sp-3)', background: 'var(--bg-inset)', borderRadius: 6 } as const;

function Detail({ label, value }: { label: string; value?: string | null }) {
  return (
    <>
      <span style={{ color: 'var(--text-muted)' }}>{label}</span>
      <span style={{ color: value ? undefined : 'var(--text-faint)' }}>{value || NA}</span>
    </>
  );
}
function Section({ title, children, wide }: { title: string; children: React.ReactNode; wide?: boolean }) {
  return (
    <div style={{ ...panel, gridColumn: wide ? '1 / -1' : undefined }}>
      <div style={{ fontWeight: 700, fontSize: 'var(--text-sm)', marginBottom: 8 }}>{title}</div>
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(110px, auto) 1fr', gap: '4px 10px', fontSize: 'var(--text-sm)' }}>{children}</div>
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
  const [form, setForm] = useState<FormState>(emptyForm(''));
  const [formError, setFormError] = useState<string | null>(null);
  const [pasteText, setPasteText] = useState('');
  const [pasteNote, setPasteNote] = useState<string | null>(null);
  const saving = useRef(false);

  const [search, setSearch] = useState('');
  const [stateFilter, setStateFilter] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [page, setPage] = useState(1);
  const pageSize = 15;

  const inputProblem = inputGstin ? gstinProblem(inputGstin) : null;

  const lookup = useQuery({
    queryKey: ['gstin-lookup', activeGstin],
    queryFn: () => api.get<LookupResponse>(`/gstin/lookup/${activeGstin}`),
    enabled: Boolean(activeGstin),
    staleTime: 30_000,
    retry: false,
  });

  const filters = { search: search.trim() || undefined, state: stateFilter.trim() || undefined, status: statusFilter || undefined };
  const filtered = Boolean(filters.search || filters.state || filters.status);
  const register = useQuery({
    queryKey: ['gstin-records', filters, page],
    queryFn: () => api.getWithMeta<GstinRecord[], PageMeta>(`/gstin/records${qs({ ...filters, page, pageSize })}`),
  });

  const save = useMutation({
    mutationFn: (payload: Record<string, unknown>) => api.post<SaveResult>('/gstin/records', payload),
    onSuccess: (saved) => {
      setSelected(saved);
      void queryClient.invalidateQueries({ queryKey: ['gstin-records'] });
      void queryClient.invalidateQueries({ queryKey: ['gstin-lookup'] });
      setModalOpen(false);
      if (saved.outcome === 'CREATED') toast.success('Saved to the register', `${saved.gstin} · ${saved.legalName}`);
      else if (saved.outcome === 'UPDATED') toast.success('Record updated', `${saved.gstin}: ${saved.changedFields.length} field(s) changed.`);
      else toast.info('Nothing changed', `${saved.gstin} was already up to date; its last-checked time was updated.`);
    },
    onError: (err) => toast.fromError(err, 'Could not save the GSTIN record'),
    onSettled: () => { saving.current = false; },
  });

  const runSearch = () => {
    const g = normalizeGstin(inputGstin);
    if (!g || gstinProblem(g)) return;
    setInputGstin(g);
    setActiveGstin(g);
    setSelected(null);
  };
  const clearSearch = () => { setInputGstin(''); setActiveGstin(null); setSelected(null); };
  const openPortal = () => window.open('https://services.gst.gov.in/services/searchtp/', '_blank', 'noopener,noreferrer');

  const openForm = (record: GstinRecord | null, gstin = '') => {
    setEditing(record);
    setForm(record ? formFromRecord(record) : emptyForm(gstin));
    setFormError(null);
    setPasteText('');
    setPasteNote(null);
    setModalOpen(true);
  };

  const applyPaste = () => {
    try {
      const { fields, missing } = readPortalDetails(pasteText);
      setForm((f) => ({
        ...f,
        ...(fields.legalName ? { legalName: fields.legalName } : {}),
        ...(fields.tradeName ? { tradeName: fields.tradeName } : {}),
        ...(fields.status ? { status: fields.status } : {}),
        ...(fields.taxpayerType ? { taxpayerType: fields.taxpayerType } : {}),
        ...(fields.registrationDate ? { registrationDate: fields.registrationDate } : {}),
        ...(fields.constitutionOfBusiness ? { constitutionOfBusiness: fields.constitutionOfBusiness } : {}),
        ...(fields.cancellationDate ? { cancellationDate: fields.cancellationDate } : {}),
        ...(fields.natureOfBusiness ? { natureOfBusiness: fields.natureOfBusiness.join('\n') } : {}),
        ...(fields.aadhaarAuthenticated ? { aadhaarAuthenticated: fields.aadhaarAuthenticated } : {}),
        ...(fields.ekycVerified ? { ekycVerified: fields.ekycVerified } : {}),
        ...(fields.stateJurisdiction ? { stateJurisdiction: { ...f.stateJurisdiction, ...fields.stateJurisdiction } } : {}),
        ...(fields.centralJurisdiction ? { centralJurisdiction: { ...f.centralJurisdiction, ...fields.centralJurisdiction } } : {}),
        ...(fields.principalAddress ? { principalAddress: fields.principalAddress } : {}),
        ...(fields.additionalAddresses ? { additionalAddresses: fields.additionalAddresses } : {}),
      }));
      setPasteNote(missing.length ? `Filled what was there. Not in the pasted details (left as they are): ${missing.join(', ')}.` : 'Filled every field from the pasted details.');
    } catch {
      setPasteNote('That is not portal data this screen can read. Type the details into the form instead.');
    }
  };

  const submit = () => {
    if (saving.current) return; // a second click while the first save runs
    const problem = gstinProblem(form.gstin);
    if (problem) { setFormError(`GSTIN: ${problem}`); return; }
    if (!form.legalName.trim()) { setFormError('Type the Legal Name of Business as the portal shows it.'); return; }
    if (!form.status) { setFormError('Choose the GSTIN status the portal shows.'); return; }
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
      natureOfBusiness: lines(form.natureOfBusiness), additionalTradeNames: lines(form.additionalTradeNames),
      goodsAndServices: lines(form.goodsAndServices),
      stateJurisdiction: form.stateJurisdiction, centralJurisdiction: form.centralJurisdiction,
      principalAddress: form.principalAddress, additionalAddresses: form.additionalAddresses,
      loaLopFrom: form.loaLopFrom || null, loaLopTo: form.loaLopTo || null, sourceProvider: form.sourceProvider,
      // The edit form holds every saved field, so what it sends is the record (a cleared field clears).
      ...(editing ? { replace: true, expectedUpdatedAt: editing.updatedAt } : {}),
    });
  };

  const exportRegister = (format: 'xlsx' | 'csv', all = false) =>
    void download(`/gstin/export${qs({ format, ...(all ? {} : filters) })}`, `zolex-gstin-register.${format}`, 'Could not export the GSTIN register');

  const shown: GstinRecord | null = selected ?? lookup.data?.savedRecord ?? null;
  const set = <K extends keyof FormState>(k: K, v: FormState[K]) => setForm((f) => ({ ...f, [k]: v }));
  const setPart = (k: 'stateJurisdiction' | 'centralJurisdiction' | 'principalAddress', part: string, v: string) =>
    setForm((f) => ({ ...f, [k]: { ...f[k], [part]: v } }));
  const setPlace = (i: number, part: keyof GstinAddress, v: string) =>
    setForm((f) => ({ ...f, additionalAddresses: f.additionalAddresses.map((a, j) => (j === i ? { ...a, [part]: v } : a)) }));

  return (
    <>
      <PageHeader
        title="GSTIN Lookup"
        subtitle="Check a GSTIN, verify it on the official GST portal, and keep the taxpayer details in one register"
        breadcrumbs={[{ label: 'GSTIN Lookup' }]}
        actions={
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <Button variant="secondary" size="sm" icon={<ExternalLink size={14} />} onClick={openPortal}>Open GST Portal</Button>
            {mayCreate && <Button variant="primary" size="sm" icon={<Plus size={14} />} onClick={() => openForm(null, activeGstin ?? '')}>Save Record</Button>}
          </div>
        }
      />

      <HelpStrip>
        1. Type the GSTIN and press Search. 2. Press "Open GST Portal" and read the details there. 3. Press "Save Record" and
        enter what the portal shows. A correct-looking number is not proof that it is registered.
      </HelpStrip>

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
            <Button variant="primary" icon={<Search size={14} />} onClick={runSearch} disabled={!inputGstin || Boolean(inputProblem) || lookup.isFetching}>Search</Button>
            <Button variant="secondary" onClick={clearSearch} disabled={!inputGstin && !activeGstin}>Clear</Button>
          </div>
        </div>
      </Card>

      {lookup.isFetching && <Card style={{ marginBottom: 'var(--sp-4)' }}><LoadingBlock label="Checking the number and the register…" height={110} /></Card>}
      {lookup.error && !lookup.isFetching && (
        <Card style={{ marginBottom: 'var(--sp-4)' }}><ErrorState error={lookup.error} onRetry={() => void lookup.refetch()} /></Card>
      )}

      {lookup.data && !lookup.isFetching && (
        <Card style={{ marginBottom: 'var(--sp-4)' }}>
          <div style={{ padding: 'var(--sp-4)', display: 'flex', flexDirection: 'column', gap: 'var(--sp-3)' }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
              <span style={{ fontSize: 'var(--text-lg)', fontWeight: 700, fontFamily: 'var(--font-mono)' }}>{lookup.data.gstin}</span>
              <Badge tone="success">Format correct</Badge>
              {lookup.data.structure && <Badge tone="info">{lookup.data.structure.stateName} ({lookup.data.structure.stateCode})</Badge>}
              {lookup.data.structure?.pan
                ? <Badge tone="neutral">PAN {lookup.data.structure.pan} · {lookup.data.structure.panEntityType}</Badge>
                : <Badge tone="neutral">{lookup.data.structure?.panEntityType}</Badge>}
            </div>
            <Banner tone="info">{lookup.data.formatNote}</Banner>
            {lookup.data.verification.outcome.kind === 'ERROR' && (
              <Banner tone="warning">{lookup.data.verification.outcome.message} Saved details were not changed.</Banner>
            )}
            {lookup.data.verification.note && <Banner tone="warning">{lookup.data.verification.note}</Banner>}
            <div style={{ fontSize: 'var(--text-sm)' }}>
              {lookup.data.savedRecord
                ? <>Already in your register: <strong>{lookup.data.savedRecord.legalName}</strong>, last checked {when(lookup.data.savedRecord.lookupTimestamp)} ({SOURCE_WORD[lookup.data.savedRecord.sourceProvider] ?? lookup.data.savedRecord.sourceProvider}).</>
                : <>Not in your register yet. {lookup.data.verification.outcome.message}</>}
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <Button size="sm" variant="secondary" icon={<ExternalLink size={13} />} onClick={openPortal}>Verify on the GST Portal</Button>
              {!lookup.data.savedRecord && mayCreate && (
                <Button size="sm" variant="primary" icon={<Plus size={13} />} onClick={() => openForm(null, lookup.data!.gstin)}>Save Record</Button>
              )}
              {lookup.data.savedRecord && mayEdit && (
                <Button size="sm" variant="primary" icon={<Edit3 size={13} />} onClick={() => openForm(lookup.data!.savedRecord)}>Update Record</Button>
              )}
            </div>
          </div>
        </Card>
      )}

      {/* ── The record ─────────────────────────────────────────────────── */}
      {shown && (
        <Card style={{ marginBottom: 'var(--sp-4)' }}>
          <div style={{ padding: 'var(--sp-4)', borderBottom: '1px solid var(--border-subtle)', display: 'flex', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
            <div style={{ minWidth: 0 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                <h2 style={{ fontSize: 'var(--text-lg)', fontWeight: 700, margin: 0, overflowWrap: 'anywhere' }}>{shown.legalName}</h2>
                <Badge tone={statusTone(shown.status)}>{statusLabel(shown.status)}</Badge>
                {shown.taxpayerType && <Badge tone="info">{shown.taxpayerType}</Badge>}
              </div>
              {shown.tradeName && <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-muted)', marginTop: 2 }}>Trade name: <strong>{shown.tradeName}</strong></div>}
              <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)', marginTop: 4 }}>
                <span style={{ fontFamily: 'var(--font-mono)', fontWeight: 600 }}>{shown.gstin}</span>
                {shown.gstinState && ` · ${shown.gstinState}`}
                {' · '}Source: {SOURCE_WORD[shown.sourceProvider] ?? shown.sourceProvider}
                {shown.lookupTimestamp && ` · Last checked ${when(shown.lookupTimestamp)}`}
                {shown.updatedByName && ` by ${shown.updatedByName}`}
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
              <Detail label="Other trade names" value={shown.additionalTradeNames.join(', ')} />
              <Detail label="Nature of business" value={shown.natureOfBusiness.join(', ')} />
              {shown.goodsAndServices.length > 0 && <Detail label="Goods and services" value={shown.goodsAndServices.join(', ')} />}
            </Section>
            <Section title="State jurisdiction">
              <Detail label="State" value={shown.stateJurisdiction.state} />
              <Detail label="Division" value={shown.stateJurisdiction.division} />
              <Detail label="Range" value={shown.stateJurisdiction.range} />
              <Detail label="Unit / Ghatak" value={shown.stateJurisdiction.unitGhatak} />
            </Section>
            <Section title="Central jurisdiction">
              <Detail label="State / Authority" value={shown.centralJurisdiction.authority} />
              <Detail label="Zone" value={shown.centralJurisdiction.zone} />
              <Detail label="Commissionerate" value={shown.centralJurisdiction.commissionerate} />
              <Detail label="Division" value={shown.centralJurisdiction.division} />
              <Detail label="Range" value={shown.centralJurisdiction.range} />
            </Section>
            <div style={{ ...panel, gridColumn: '1 / -1' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontWeight: 700, fontSize: 'var(--text-sm)', marginBottom: 6 }}>
                <MapPin size={14} /> Principal place of business
              </div>
              <div style={{ fontSize: 'var(--text-sm)', color: formatAddress(shown.principalAddress) ? undefined : 'var(--text-faint)' }}>
                {formatAddress(shown.principalAddress) || NA}
              </div>
              <div style={{ fontWeight: 700, fontSize: 'var(--text-sm)', margin: '12px 0 6px' }}>
                Additional places of business ({shown.additionalAddresses.length})
              </div>
              {shown.additionalAddresses.length === 0
                ? <div style={{ fontSize: 'var(--text-sm)', color: 'var(--text-faint)' }}>None recorded</div>
                : (
                  <ol style={{ margin: 0, paddingLeft: 20, fontSize: 'var(--text-sm)' }}>
                    {shown.additionalAddresses.map((a, i) => <li key={i}>{formatAddress(a) || NA}</li>)}
                  </ol>
                )}
            </div>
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
                          message={filtered ? 'Change or clear the filters.' : 'Search a GSTIN above, verify it on the GST portal, then press Save Record.'} />
            ) : (
              <>
                <div style={{ overflowX: 'auto' }}>
                  <table className="table" style={{ width: '100%', minWidth: 760 }}>
                    <thead>
                      <tr>
                        <th>GSTIN / UIN</th><th>Legal name</th><th>Trade name</th><th>State</th><th>Status</th>
                        <th>Registered on</th><th>Last checked</th><th className="right">Action</th>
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
        title={editing ? `Update ${editing.gstin}` : 'Save GSTIN Record'}
        subtitle="Enter what the official GST portal shows. Leave a field empty if the portal does not show it."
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
          {formError && <Banner tone="danger">{formError}</Banner>}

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

          <div style={grid}>
            <Field label="GSTIN / UIN" required error={form.gstin && gstinProblem(form.gstin) ? gstinProblem(form.gstin)! : undefined}>
              <Input value={form.gstin} maxLength={20} disabled={Boolean(editing)} style={{ fontFamily: 'var(--font-mono)', fontWeight: 600 }}
                     onChange={(e) => set('gstin', e.target.value.toUpperCase())} />
            </Field>
            <Field label="GSTIN/UIN status" required>
              <Select value={form.status} onChange={(e) => set('status', e.target.value)} placeholder="Choose what the portal shows" options={[...GSTIN_STATUS_OPTIONS]} />
            </Field>
            <Field label="Source">
              <Select value={form.sourceProvider} onChange={(e) => set('sourceProvider', e.target.value as FormState['sourceProvider'])}
                      options={[{ value: 'OFFICIAL_PORTAL', label: 'Read on the official GST portal' }, { value: 'MANUAL_ENTRY', label: 'From a document (e.g. certificate)' }]} />
            </Field>
          </div>
          <div style={grid}>
            <Field label="Legal Name of Business" required><Input value={form.legalName} onChange={(e) => set('legalName', e.target.value)} /></Field>
            <Field label="Trade Name"><Input value={form.tradeName} onChange={(e) => set('tradeName', e.target.value)} /></Field>
          </div>
          <div style={grid}>
            <Field label="Effective Date of Registration"><Input type="date" value={form.registrationDate} onChange={(e) => set('registrationDate', e.target.value)} /></Field>
            <Field label="Constitution of Business"><Input value={form.constitutionOfBusiness} placeholder="e.g. Private Limited Company" onChange={(e) => set('constitutionOfBusiness', e.target.value)} /></Field>
            <Field label="Taxpayer Type">
              <Input value={form.taxpayerType} list="gstin-taxpayer-types" placeholder="e.g. Regular" onChange={(e) => set('taxpayerType', e.target.value)} />
              <datalist id="gstin-taxpayer-types">{TAXPAYER_TYPES.map((t) => <option key={t} value={t} />)}</datalist>
            </Field>
            <Field label="Cancellation Date"><Input type="date" value={form.cancellationDate} onChange={(e) => set('cancellationDate', e.target.value)} /></Field>
            <Field label="Aadhaar Authenticated"><Select value={form.aadhaarAuthenticated} onChange={(e) => set('aadhaarAuthenticated', e.target.value)} options={[...YES_NO_OPTIONS]} /></Field>
            <Field label="e-KYC Verified"><Select value={form.ekycVerified} onChange={(e) => set('ekycVerified', e.target.value)} options={[...YES_NO_OPTIONS]} /></Field>
          </div>
          <div style={grid}>
            <Field label="Nature of Business Activities" hint="One per line"><Textarea rows={3} value={form.natureOfBusiness} onChange={(e) => set('natureOfBusiness', e.target.value)} /></Field>
            <Field label="Additional Trade Names" hint="One per line"><Textarea rows={3} value={form.additionalTradeNames} onChange={(e) => set('additionalTradeNames', e.target.value)} /></Field>
            <Field label="Goods and Services" hint="One per line (optional)"><Textarea rows={3} value={form.goodsAndServices} onChange={(e) => set('goodsAndServices', e.target.value)} /></Field>
          </div>

          <div>
            <div style={{ fontWeight: 700, fontSize: 'var(--text-sm)', marginBottom: 6 }}>State jurisdiction</div>
            <div style={grid}>
              {([['state', 'State'], ['division', 'Division'], ['range', 'Range'], ['unitGhatak', 'Unit / Ghatak']] as const).map(([k, label]) => (
                <Field key={k} label={label}><Input value={form.stateJurisdiction[k] ?? ''} onChange={(e) => setPart('stateJurisdiction', k, e.target.value)} /></Field>
              ))}
            </div>
          </div>
          <div>
            <div style={{ fontWeight: 700, fontSize: 'var(--text-sm)', marginBottom: 6 }}>Central jurisdiction</div>
            <div style={grid}>
              {([['authority', 'State / Authority'], ['zone', 'Zone'], ['commissionerate', 'Commissionerate'], ['division', 'Division'], ['range', 'Range']] as const).map(([k, label]) => (
                <Field key={k} label={label}><Input value={form.centralJurisdiction[k] ?? ''} onChange={(e) => setPart('centralJurisdiction', k, e.target.value)} /></Field>
              ))}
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
          {editing && (
            <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
              Saving replaces the stored details with this form: a field you empty is cleared. If someone else changed this record after you opened it, the save is refused and you are asked to reload.
            </div>
          )}
        </div>
      </Modal>
    </>
  );
}
