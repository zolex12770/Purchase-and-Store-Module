import { useState, useEffect, useRef } from 'react';
import { Printer, Download, X, FileText, ExternalLink, FileDown } from 'lucide-react';
import { fetchHtml, saveBlob, downloadFile, ApiError } from '../../lib/api';
import { Link } from 'react-router-dom';
import { useAuth } from '../../lib/auth';
import { useToast } from '../../components/Toast';
import { Button, Modal, LoadingBlock, Select } from '../../components/ui';
import { missingFieldsText } from './jobWorkShared';

// p2-jw: which copy the document marks (Original / Duplicate / Triplicate) is chosen here and
// rendered by the server; the documents carry no script of their own.
type CopyType = 'original' | 'duplicate' | 'triplicate';
const withCopy = (url: string, copy: CopyType) => `${url}${url.includes('?') ? '&' : '?'}copy=${copy}`;

interface JobWorkPrintModalProps {
  open: boolean;
  onClose: () => void;
  title: string;
  documentUrl: string | null;
  downloadFilename?: string;
}

export function JobWorkPrintModal({
  open,
  onClose,
  title,
  documentUrl,
  downloadFilename = 'job-work-document.html',
}: JobWorkPrintModalProps) {
  const { can } = useAuth();
  const toast = useToast();
  const [html, setHtml] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [downloadingPdf, setDownloadingPdf] = useState(false);
  const [copy, setCopy] = useState<CopyType>('original');
  const [loadError, setLoadError] = useState<string | null>(null);
  // p3-jw: the supplier record to complete when a statutory print lacks its GSTIN / state / address.
  const [supplierLink, setSupplierLink] = useState<string | null>(null);
  const iframeRef = useRef<HTMLIFrameElement>(null);

  useEffect(() => {
    if (!open || !documentUrl) {
      setHtml(null);
      setLoading(false);
      return;
    }

    let active = true;
    setLoading(true);
    setHtml(null);
    setLoadError(null);

    fetchHtml(withCopy(documentUrl, copy))
      .then((data) => {
        if (active) {
          setHtml(data);
          setLoading(false);
        }
      })
      .catch((err) => {
        if (active) {
          setLoading(false);
          // A statutory print the server refuses (422) says what is missing: show it here.
          const message = err instanceof Error ? err.message : 'The document could not be loaded.';
          const extra = err instanceof ApiError ? missingFieldsText(err.details) : null;
          setLoadError(extra && !message.includes('missing') && !message.includes('lacks') ? `${message} ${extra}` : message);
          const link = err instanceof ApiError && typeof err.details?.supplierLink === 'string' ? err.details.supplierLink : null;
          setSupplierLink(link);
        }
      });

    return () => {
      active = false;
    };
  }, [open, documentUrl, copy]);

  const handlePrint = () => {
    const win = iframeRef.current?.contentWindow;
    if (!html || !win) {
      toast.error('Print preview is not ready yet');
      return;
    }
    win.focus();
    win.print();
  };

  const handleDownload = () => {
    if (!html) return;
    const blob = new Blob([html], { type: 'text/html;charset=utf-8' });
    saveBlob(blob, downloadFilename);
    toast.success('Document downloaded successfully');
  };

  const handleDownloadPdf = async () => {
    if (!documentUrl) return;
    const pdfUrl = withCopy(documentUrl.replace('/job-work/documents/', '/job-work/documents/pdf/'), copy);
    setDownloadingPdf(true);
    try {
      const pdfFallbackName = downloadFilename.replace(/\.html$/i, '.pdf');
      await downloadFile(pdfUrl, pdfFallbackName);
      toast.success('Vector PDF downloaded successfully');
    } catch (err) {
      toast.fromError(err, 'Failed to generate vector PDF');
    } finally {
      setDownloadingPdf(false);
    }
  };

  const handleOpenExternal = () => {
    if (!html) return;
    const w = window.open('', '_blank');
    if (w) {
      w.document.open();
      w.document.write(html);
      w.document.close();
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      size="xl"
      title={
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <FileText size={18} style={{ color: 'var(--module-job-work)' }} />
          <span>{title}</span>
        </div>
      }
      footer={
        <div style={{ display: 'flex', justifyContent: 'space-between', width: '100%', alignItems: 'center' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 'var(--fs-12)', color: 'var(--text-3)' }}>
            <span>Copy</span>
            <div style={{ width: 210 }}>
              <Select value={copy} onChange={(e) => setCopy(e.target.value as CopyType)} aria-label="Copy to print">
                <option value="original">Original for recipient</option>
                <option value="duplicate">Duplicate for transporter</option>
                <option value="triplicate">Triplicate for supplier</option>
              </Select>
            </div>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <Button variant="ghost" onClick={onClose} icon={<X size={15} />}>
              Close
            </Button>
            <Button
              variant="secondary"
              onClick={handleOpenExternal}
              disabled={loading || !html}
              icon={<ExternalLink size={15} />}
              title="Open full document in a new browser window"
            >
              Open in Tab
            </Button>
            <Button
              variant="secondary"
              onClick={handleDownloadPdf}
              disabled={loading || !html || downloadingPdf}
              icon={<FileDown size={15} />}
              title="Download high-resolution vector PDF"
            >
              {downloadingPdf ? 'Generating PDF…' : 'Download PDF'}
            </Button>
            <Button
              variant="secondary"
              onClick={handleDownload}
              disabled={loading || !html}
              icon={<Download size={15} />}
              title="Download HTML file"
            >
              HTML
            </Button>
            <Button
              variant="primary"
              onClick={handlePrint}
              disabled={loading || !html}
              icon={<Printer size={15} />}
            >
              Print Document
            </Button>
          </div>
        </div>
      }
    >
      <div style={{ minHeight: '75vh', position: 'relative', background: '#f1f5f9', borderRadius: 'var(--radius-md)', overflow: 'hidden' }}>
        {loading ? (
          <div style={{ padding: '60px 0' }}>
            <LoadingBlock height={300} />
          </div>
        ) : html ? (
          <iframe
            ref={iframeRef}
            srcDoc={html}
            sandbox="allow-same-origin allow-modals"
            title={title}
            style={{
              width: '100%',
              height: '75vh',
              border: 'none',
              background: '#ffffff',
            }}
          />
        ) : loadError ? (
          <div role="alert" data-testid="jw-print-error" style={{ padding: 40, textAlign: 'center', color: 'var(--text-danger)', fontWeight: 600, lineHeight: 1.5 }}>
            {loadError}
            {supplierLink && (
              <div style={{ marginTop: 12, fontWeight: 400 }}>
                {can('supplier.edit')
                  ? <Link to={supplierLink} data-testid="jw-print-supplier-link" onClick={onClose}>Open the supplier record to complete it</Link>
                  : <span style={{ color: 'var(--text-2)' }}>Ask a user who may edit suppliers to complete this supplier record.</span>}
              </div>
            )}
          </div>
        ) : (
          <div style={{ padding: 40, textAlign: 'center', color: 'var(--text-3)' }}>
            No document preview available.
          </div>
        )}
      </div>
    </Modal>
  );
}
