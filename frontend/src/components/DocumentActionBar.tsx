/**
 * Unified Preview, Print & PDF Download controls backed by ONE rendering source
 * (`GET /:base/print-view`, `GET /:base/pdf`, `GET /:base/xlsx`), so Preview,
 * Browser Print and Downloaded PDF always render the identical document layout.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Download, Eye, FileSpreadsheet, Printer, RefreshCw } from 'lucide-react';
import { api, downloadFile, fetchHtml } from '../lib/api';
import { useAuth } from '../lib/auth';
import { formatDateTime } from '../lib/format';
import { newSubmissionKey } from '../lib/submission';
import { DOC_KINDS, type DocKind, type DocRights, type PrintStatus } from './DocumentSoftCopyModal';
import { useToast } from './Toast';
import { Banner, Button, LoadingBlock } from './ui';

const fileName = (docNo: string, ext: string) => `${docNo.replace(/[\\/:*?"<>|]+/g, '-') || 'document'}.${ext}`;

async function recordPrintEvent(kind: DocKind, id: number, channel: 'PRINT' | 'PDF'): Promise<PrintStatus | null> {
  try {
    return await api.post<PrintStatus>(`/documents/${kind}/${id}/prints`, { channel }, { idempotencyKey: newSubmissionKey() });
  } catch {
    return null;
  }
}

function triggerHiddenPrint(html: string): Promise<void> {
  return new Promise((resolve) => {
    const iframe = document.createElement('iframe');
    iframe.style.position = 'fixed';
    iframe.style.left = '-9999px';
    iframe.style.top = '0';
    iframe.style.width = '210mm';
    iframe.style.height = '297mm';
    iframe.style.opacity = '0';
    iframe.style.pointerEvents = 'none';
    iframe.style.border = '0';
    iframe.setAttribute('aria-hidden', 'true');
    iframe.setAttribute('sandbox', 'allow-same-origin allow-modals');
    let removed = false;
    const removeFrame = () => {
      if (removed) return;
      removed = true;
      iframe.remove();
    };
    const fallbackTimer = window.setTimeout(removeFrame, 120_000);
    iframe.onload = () => {
      const win = iframe.contentWindow;
      if (!win) {
        window.clearTimeout(fallbackTimer);
        removeFrame();
        resolve();
        return;
      }
      const onAfterPrint = () => {
        window.clearTimeout(fallbackTimer);
        window.setTimeout(removeFrame, 250);
      };
      win.addEventListener('afterprint', onAfterPrint, { once: true });
      const waitReady = win.document?.fonts?.ready ?? Promise.resolve();
      void waitReady.catch(() => undefined).then(() => {
        window.requestAnimationFrame(() => {
          window.setTimeout(() => {
            try {
              win.focus();
              win.print();
            } finally {
              resolve();
            }
          }, 80);
        });
      });
    };
    iframe.srcdoc = html;
    document.body.appendChild(iframe);
  });
}

export function DocumentActionBar({
  kind,
  id,
  docNo,
  onOpenPreview,
  onAfterCopy,
  primaryPrint = false,
  previewLabel = 'Print Preview',
  rights,
}: {
  kind: DocKind;
  id: number;
  docNo: string;
  onOpenPreview: () => void;
  onAfterCopy?: () => void;
  primaryPrint?: boolean;
  previewLabel?: string;
  /** This document's rights when they are not its kind's (a Direct-PO URS). */
  rights?: DocRights;
}) {
  const info = DOC_KINDS[kind];
  const { can } = useAuth();
  const toast = useToast();
  const mayPrint = can(rights?.view ?? info.view, rights?.print ?? info.print);
  const [busy, setBusy] = useState<'print' | 'pdf' | null>(null);

  const handleDirectPrint = async () => {
    setBusy('print');
    try {
      const html = await fetchHtml(`${info.base(id)}/print-view`);
      await triggerHiddenPrint(html);
      await recordPrintEvent(kind, id, 'PRINT');
      onAfterCopy?.();
    } catch (err) {
      toast.fromError(err, 'Could not prepare the document for printing');
    } finally {
      setBusy(null);
    }
  };

  const handleDownloadPdf = async () => {
    setBusy('pdf');
    try {
      await downloadFile(`${info.base(id)}/pdf`, fileName(docNo, 'pdf'));
      await recordPrintEvent(kind, id, 'PDF');
      onAfterCopy?.();
    } catch (err) {
      toast.fromError(err, 'Could not download the PDF');
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      <Button variant="secondary" size="sm" icon={<Eye size={13} />} onClick={onOpenPreview} disabled={busy !== null}>
        {previewLabel}
      </Button>
      {mayPrint && (
        <>
          <Button
            variant={primaryPrint ? 'primary' : 'secondary'}
            size="sm"
            icon={<Printer size={13} />}
            loading={busy === 'print'}
            disabled={busy !== null}
            onClick={() => void handleDirectPrint()}
          >
            Print
          </Button>
          <Button
            variant="secondary"
            size="sm"
            icon={<Download size={13} />}
            loading={busy === 'pdf'}
            disabled={busy !== null}
            onClick={() => void handleDownloadPdf()}
          >
            Download PDF
          </Button>
        </>
      )}
    </>
  );
}

/**
 * Inline A4 document preview backed by the exact same `/print-view` HTML
 * rendered for browser Print and Chromium PDF generation.
 */
export function EmbeddedDocumentPreview({
  kind,
  id,
  docNo,
  refreshKey,
  rights,
}: {
  kind: DocKind;
  id: number;
  docNo: string;
  refreshKey?: unknown;
  /** This document's rights when they are not its kind's (a Direct-PO URS). */
  rights?: DocRights;
}) {
  const info = DOC_KINDS[kind];
  const { can } = useAuth();
  const toast = useToast();
  const mayPrint = can(rights?.view ?? info.view, rights?.print ?? info.print);
  const frameRef = useRef<HTMLIFrameElement>(null);
  const seq = useRef(0);
  const [html, setHtml] = useState<string | null>(null);
  const [status, setStatus] = useState<PrintStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<'print' | 'pdf' | 'xlsx' | null>(null);

  const load = useCallback(async () => {
    const mine = ++seq.current;
    setLoading(true);
    setError(null);
    try {
      const [doc, prints] = await Promise.all([
        fetchHtml(`${info.base(id)}/print-view`),
        api.get<PrintStatus>(`/documents/${kind}/${id}/prints`),
      ]);
      if (mine !== seq.current) return;
      setHtml(doc);
      setStatus(prints);
    } catch (err) {
      if (mine !== seq.current) return;
      setHtml(null);
      setError(err instanceof Error ? err.message : 'The document could not be loaded.');
    } finally {
      if (mine === seq.current) setLoading(false);
    }
  }, [id, info, kind]);

  useEffect(() => {
    void load();
  }, [load, refreshKey]);

  const record = async (channel: 'PRINT' | 'PDF') => {
    const next = await recordPrintEvent(kind, id, channel);
    if (next) {
      setStatus(next);
      await load();
    }
  };

  const doPrint = async () => {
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

  const doPdf = async () => {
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

  const doXlsx = async () => {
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

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 'var(--sp-3)' }}>
      <div
        className="row"
        style={{
          justifyContent: 'space-between',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: 'var(--sp-2)',
          padding: 'var(--sp-3) var(--sp-4)',
          background: 'var(--surface-2)',
          border: '1px solid var(--border-subtle)',
          borderRadius: 'var(--radius-md)',
        }}
      >
        <div style={{ fontSize: 'var(--text-xs)', color: 'var(--text-muted)' }}>
          {printed
            ? `Printed ${status.printCount} time${status.printCount === 1 ? '' : 's'} · first ${formatDateTime(status.firstPrintedAt)}${status.firstPrintedBy ? ` by ${status.firstPrintedBy}` : ''}`
            : 'Preview, Print and Download PDF share the identical official document format.'}
        </div>
        <div className="row" style={{ gap: 'var(--sp-2)', flexWrap: 'wrap' }}>
          <Button variant="ghost" size="sm" icon={<RefreshCw size={13} />} onClick={() => void load()} disabled={loading || busy !== null}>
            Refresh
          </Button>
          {mayPrint && (
            <>
              <Button variant="secondary" size="sm" icon={<FileSpreadsheet size={13} />} loading={busy === 'xlsx'} disabled={!html || busy !== null} onClick={() => void doXlsx()}>
                Download Excel
              </Button>
              <Button variant="secondary" size="sm" icon={<Download size={13} />} loading={busy === 'pdf'} disabled={!html || busy !== null} onClick={() => void doPdf()}>
                Download PDF
              </Button>
              <Button variant="primary" size="sm" icon={<Printer size={13} />} loading={busy === 'print'} disabled={!html || busy !== null} onClick={() => void doPrint()}>
                {kind !== 'po' && printed ? 'Reprint' : 'Print'}
              </Button>
            </>
          )}
        </div>
      </div>

      {loading && !html ? (
        <LoadingBlock height={620} label="Loading official document format…" />
      ) : error ? (
        <Banner tone="danger">{error}</Banner>
      ) : (
        <div
          style={{
            background: '#e5e7eb',
            padding: 'var(--sp-4)',
            borderRadius: 'var(--radius-md)',
            border: '1px solid var(--border-subtle)',
            display: 'flex',
            justifyContent: 'center',
          }}
        >
          <iframe
            ref={frameRef}
            title={`${info.label} ${docNo} official preview`}
            sandbox="allow-same-origin allow-modals"
            srcDoc={html ?? ''}
            style={{
              width: '100%',
              maxWidth: 860,
              height: '78vh',
              border: '1px solid #cbd5e1',
              borderRadius: 'var(--radius-sm)',
              background: '#fff',
              boxShadow: '0 4px 18px rgba(15, 23, 42, 0.10)',
            }}
          />
        </div>
      )}
    </div>
  );
}
