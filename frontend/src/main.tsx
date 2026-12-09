import { StrictMode, useEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { QueryClientProvider } from '@tanstack/react-query';

// The UI face, bundled into dist/assets so it is served over the LAN with no
// internet. Its @font-face rules are split by unicode-range, so a browser only
// fetches the latin (and, for ₹, latin-ext) files it actually needs.
import '@fontsource-variable/inter';
import './styles/tokens.css';
import './styles/base.css';
import './styles/simple.css';
// p9: the premium rose / champagne layer over the foundation (after it, so it wins ties).
import './styles/premium.css';

import { AuthProvider } from './lib/auth';
import { ThemeProvider } from './lib/theme';
import { ToastProvider, useToast } from './components/Toast';
// p9: the success celebration after a confirmed important action (lib/celebrate.ts).
import { CelebrationHost } from './components/Celebration';
import { reportUnhandledApiError } from './lib/unhandledApiErrors';
import { createAppQueryClient } from './lib/queryPolicy';
import { DataBootstrap } from './lib/dataBootstrap';
import { installKeyboardNav } from './lib/keyboardNav';
import App from './App';

// Owner directive 8-Dec-2026: spreadsheet-like arrow keys in every form and editable grid
// (Down after typing goes to the cell below), one listener for the whole app: lib/keyboardNav.ts.
installKeyboardNav();

// perf: one-hour cache, staleTime per class of data, list pages kept while the next loads,
// writes mark the cache stale (lib/queryPolicy.ts); the login prefetch is DataBootstrap.
const queryClient = createAppQueryClient();

/** An API failure nobody awaited is shown as a toast, not lost (C12): lib/unhandledApiErrors.ts. */
function UnhandledApiErrors() {
  const toast = useToast();
  useEffect(() => {
    const onRejection = (event: PromiseRejectionEvent) => { reportUnhandledApiError(event, (err) => toast.fromError(err)); };
    window.addEventListener('unhandledrejection', onRejection);
    return () => window.removeEventListener('unhandledrejection', onRejection);
  }, [toast]);
  return null;
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>
        <BrowserRouter>
          <ToastProvider>
            <UnhandledApiErrors />
            <CelebrationHost />
            <AuthProvider>
              <DataBootstrap>
                <App />
              </DataBootstrap>
            </AuthProvider>
          </ToastProvider>
        </BrowserRouter>
      </ThemeProvider>
    </QueryClientProvider>
  </StrictMode>,
);
