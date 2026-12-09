/**
 * The Terms & Conditions module (migration 078), as other modules use it.
 *
 * loadPoTermsForPrint(q, poId) is the PO print's contract (decisions.md): the terms of the PO's
 * latest revision as [{ typeName, typeOrder, code, text }] in print order, [] when it has none (an
 * order issued before 078 prints its payment_terms text instead).
 */
export { loadPoTermsForPrint } from './po-terms.js';
