/**
 * The soft copy of a Purchase Indent, Purchase Order, GRN, Requisition Slip,
 * Material Issue Slip (p2-docs) or URS (migration 148): preview, Print, Download
 * PDF and Download Excel, shared by the detail pages and the Documents page.
 *
 * The document comes from its module's own endpoints (print-view, pdf, xlsx), so
 * the preview, the paper, the PDF and the spreadsheet are one document. A print
 * or a PDF is recorded once it was produced (POST /documents/:kind/:id/prints),
 * and the server marks every later copy REPRINT with its copy number. The
 * buttons follow the user's rights for convenience only: the server refuses a
 * PDF, an Excel copy or a print record without the print right.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Download, FileSpreadsheet, Printer, RefreshCw } from 'lucide-react';
import { api, downloadFile, fetchHtml } from '../lib/api';
import { useAuth } from '../lib/auth';
import { formatDateTime } from '../lib/format';
import { newSubmissionKey } from '../lib/submission';
import { useToast } from './Toast';
import { Banner, Button, LoadingBlock, Modal } from './ui';

export type DocKind = 'indent' | 'po' | 'grn' | 'requisition' | 'issue-slip' | 'urs';

export interface DocKindInfo {
  label: string;
  /** The document's own endpoint, under which print-view, pdf and xlsx live. */
  base: (id: number) => string;
  view: string;
  print: string;
}

/** The rights of one document when they are not its kind's: a Direct-PO URS takes the purchase-order rights. */
export interface DocRights {
  view: string;
  print: string;
}

export const DOC_KINDS: Record<DocKind, DocKindInfo> = {
  indent: { label: 'Purchase Indent', base: (id) => `/indents/${id}`, view: 'indent.view', print: 'indent.print' },
  po: { label: 'Purchase Order', base: (id) => `/purchase-orders/${id}`, view: 'po.view', print: 'po.print' },
  grn: { label: 'Goods Receipt Note', base: (id) => `/grn/${id}`, view: 'grn.view', print: 'grn.print' },
  requisition: { label: 'Requisition Slip', base: (id) => `/requisitions/${id}`, view: 'requisition.view', print: 'requisition.print' },
  'issue-slip': {
    label: 'Material Issue Slip', base: (id) => `/requisitions/issues/${id}`, view: 'requisition.view', print: 'requisition.print',
  },
  // A URS takes the rights of the document it belongs to: these are an indent URS's; a Direct-PO URS
  // passes the purchase-order rights (`rights`, lib/urs.ts ursDocRights). The server checks the same.
  urs: { label: 'URS', base: (id) => `/urs/${id}`, view: 'indent.view', print: 'indent.print' },
};

export interface PrintStatus {
  printCount: number;
  firstPrintedAt: string | null;
  firstPrintedBy: string | null;
  lastPrintedAt: string | null;
  lastPrintedBy: string | null;
}

/** A file name for a document number: Z/PM/00368 is saved as Z-PM-00368. */
const fileName = (docNo: string, ext: string) => `${docNo.replace(/[\\/:*?"<>|]+/g, '-') || 'document'}.${ext}`;

export function DocumentSoftCopyModal({
  kind, id, docNo, open, onClose, rights,
}: {
  kind: DocKind;
  id: number | null;
  docNo: string;
  open: boolean;
  onClose: () => void;
  /** This document's rights when they are not its kind's (a Direct-PO URS). */
  rights?: DocRights;
}) {
  const info = DOC_KINDS[kind];
  const { can } = useAuth();
  const toast = useToast();
  const mayPrint = can(rights?.view ?? info.view, rights?.print ?? info.print);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const loadSeq = useRef(0);
  const [html, setHtml] = useState<string | null>(null);
  const [status, setStatus] = useState<PrintStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [busy, setBusy] = useState<'print' | 'pdf' | 'xlsx' | null>(null);

  const load = useCallback(async () => {
    if (id == null) return;
    const mine = ++loadSeq.current;
    setLoading(true);
    setLoadError(null);
    try {
      const [doc, prints] = await Promise.all([
        fetchHtml(`${info.base(id)}/print-view`),
        api.get<PrintStatus>(`/documents/${kind}/${id}/prints`),
      ]);
      if (mine !== loadSeq.current) return;
      setHtml(doc);
      setStatus(prints);
    } catch (err) {
      if (mine !== loadSeq.current) return;
      setHtml(null);
      setLoadError(err instanceof Error ? err.message : 'The document could not be loaded.');
    } finally {
      if (mine === loadSeq.current) setLoading(false);
    }
  }, [id, info, kind]);

  useEffect(() => {
    if (open && id != null) void load();
    if (!open) {
      loadSeq.current += 1;
      setHtml(null); setStatus(null); setLoadError(null); setLoading(false); setBusy(null);
    }
  }, [open, id, load]);

  /** Counts the copy just produced; the reloaded preview then shows what the next copy will say. */
  const record = async (channel: 'PRINT' | 'PDF') => {
    if (id == null) return;
    try {
      const next = await api.post<PrintStatus>(`/documents/${kind}/${id}/prints`, { channel }, { idempotencyKey: newSubmissionKey() });
      setStatus(next);
      await load();
    } catch (err) {
      toast.fromError(err, 'The copy was produced, but recording the print failed');
    }
  };

  const print = async () => {
    const win = frameRef.current?.contentWindow;
    if (!win || !html) return;
    setBusy('print');
    try {
      win.focus();
      win.print();
      await record('PRINT');
    } finally {
      setBusy(null);
    }
  };

  const pdf = async () => {
    if (id == null) return;
    setBusy('pdf');
    try {
      await downloadFile(`${info.base(id)}/pdf`, fileName(docNo, 'pdf'));
      await record('PDF');
    } catch (err) {
      toast.fromError(err, 'Could not download the PDF');
    } finally {
      setBusy(null);
    }
  };

  const xlsx = async () => {
    if (id == null) return;
    setBusy('xlsx');
    try {
      await downloadFile(`${info.base(id)}/xlsx`, fileName(docNo, 'xlsx'));
    } catch (err) {
      toast.fromError(err, 'Could not download the Excel copy');
    } finally {
      setBusy(null);
    }
  };

  const printed = status && status.printCount > 0;
  const subtitle = !status
    ? 'The same document is printed, saved as PDF and exported to Excel.'
    : printed
      ? `Printed ${status.printCount} time${status.printCount === 1 ? '' : 's'} · first ${formatDateTime(status.firstPrintedAt)}${status.firstPrintedBy ? ` by ${status.firstPrintedBy}` : ''}${kind === 'po' ? '' : ' · the next copy is marked REPRINT'}`
      : 'Not printed yet: the first print or PDF is the original copy.';

  return (
    <Modal
      open={open}
      onClose={onClose}
      busy={busy !== null}
      title={`${info.label} — ${docNo}`}
      subtitle={subtitle}
      size="xl"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy !== null}>Close</Button>
          {mayPrint && (
            <>
              <Button variant="secondary" icon={<FileSpreadsheet size={14} />} loading={busy === 'xlsx'} disabled={!html || busy !== null} onClick={() => void xlsx()}>
                Download Excel
              </Button>
              <Button variant="secondary" icon={<Download size={14} />} loading={busy === 'pdf'} disabled={!html || busy !== null} onClick={() => void pdf()}>
                Download PDF
              </Button>
              <Button variant="primary" icon={<Printer size={14} />} loading={busy === 'print'} disabled={!html || busy !== null} onClick={() => void print()}>
                {kind !== 'po' && printed ? 'Reprint' : 'Print'}
              </Button>
            </>
          )}
        </>
      }
    >
      {!mayPrint && (
        <div style={{ marginBottom: 'var(--space-3)' }}>
          <Banner tone="info">You can preview this document. Printing, PDF and Excel copies need the print right.</Banner>
        </div>
      )}
      {loading && !html ? (
        <LoadingBlock height={500} label="Loading the document…" />
      ) : loadError ? (
        <div style={{ padding: 'var(--space-4)' }}>
          <Banner tone="danger">{loadError}</Banner>
          <div style={{ marginTop: 'var(--space-3)' }}>
            <Button variant="secondary" icon={<RefreshCw size={14} />} onClick={() => void load()}>Try again</Button>
          </div>
        </div>
      ) : (
        <iframe
          ref={frameRef}
          title={`${info.label} ${docNo} preview`}
          // No allow-scripts: the document never runs anything, whatever it holds.
          // Same origin so Print can reach it; modals so it may open the print dialog.
          sandbox="allow-same-origin allow-modals"
          srcDoc={html ?? ''}
          style={{ width: '100%', height: '72vh', border: '1px solid var(--border)', borderRadius: 'var(--radius-sm)', background: '#fff' }}
        />
      )}
    </Modal>
  );
}
