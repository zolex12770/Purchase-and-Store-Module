// Refuses `npm run build` in the MAIN checkout of the Purchase & Store ERP.
//
// Production (pm2 zolex-purchase-backend on 4001, zolex-purchase-frontend on 8080) runs straight out of
// this folder's backend\dist and frontend\dist. Building here overwrites the live system in place with
// whatever source this folder holds. That happened on 28-Nov 18:03 and 29-Nov 13:19 IST and removed
// verified fixes (document search, 2FA, user rights, the Requisition sheet fix) from production.
//
// The ONLY deployment procedure: build in the release worktree (.claude\worktrees\p3-base), then run
// deploy\windows\deploy-backend.ps1 (data copy + verification + swap + health check + automatic
// rollback) and the additive frontend copy. See DEPLOYMENT_OWNERSHIP.md in the repository root.
//
// The owner can override for a deliberate emergency: set ZOLEX_ALLOW_INPLACE_BUILD=1 for that command.
const path = require('node:path');
const here = path.resolve(process.cwd()).toLowerCase();
const main = path.resolve(__dirname, '..', '..').toLowerCase();
const inMain = here === path.join(main, 'backend') || here === path.join(main, 'frontend');
if (inMain && process.env.ZOLEX_ALLOW_INPLACE_BUILD !== '1') {
  console.error('\n  REFUSED: this is the PRODUCTION folder of the Purchase & Store ERP.');
  console.error('  Building here would overwrite the live server (ports 4001/8080) in place.');
  console.error('  Deployment owner and procedure: see DEPLOYMENT_OWNERSHIP.md in the repository root.');
  console.error('  (Owner emergency override: set ZOLEX_ALLOW_INPLACE_BUILD=1 for this one command.)\n');
  process.exit(1);
}
