/**
 * What each Google Sheets sync issue means, and what to do about it, in plain words for
 * the administrator's System Health screen. Keyed by the error_code the sync engine
 * records (google-sync/engine.ts). A code can mean something different per sheet (a GRN
 * missing from the ERP is not a missing requisition), so a few texts depend on the sheet.
 */

export interface IssueText {
  meaning: string;
  action: string;
}

const RUN_AGAIN = 'The next update reads the rows again.';

const TEXTS: Record<string, IssueText | ((sheet: string) => IssueText)> = {
  MISSING_IN_ERP: (sheet) => {
    if (/grn/i.test(sheet)) {
      return {
        meaning: 'These goods receipts are recorded in the GRN sheet but not in the ERP. Updates from the sheet never create goods receipts, so the ERP has no record of them.',
        action: 'Check them with the store. Enter each genuine receipt through the GRN screen; correct or remove sheet rows that were entered by mistake.',
      };
    }
    if (/requisition/i.test(sheet)) {
      return {
        meaning: 'These requisition lines are in the sheet but not in the ERP. Updates from the sheet never create requisitions.',
        action: 'Raise each genuine requisition through the Requisition screen; correct or remove sheet rows that were entered by mistake.',
      };
    }
    return {
      meaning: 'These rows are in the sheet but the matching document is not in the ERP. Updates from the sheet never create these documents.',
      action: 'Enter each genuine document in the ERP; correct or remove sheet rows that were entered by mistake.',
    };
  },
  GRN_NUMBER_REUSED: {
    meaning: "The store sheet and the ERP have each used these GRN numbers for a different receipt: the ERP's GRN of the same number lists other items. Updates from the sheet never create goods receipts, so the sheet's receipt is not in the ERP under that number.",
    action: "Check each receipt with the store. The ERP's GRN keeps its number, so the sheet's receipt needs its own: if it is genuine, post it through the GRN screen and write the number the ERP gives it into the sheet rows; if the rows were entered by mistake, correct or remove them. The next update reads the rows again.",
  },
  GRN_LINE_REMOVED_IN_ERP: {
    meaning: 'These sheet rows record a GRN line that was removed from the GRN in the ERP by an amendment (with a reason, recorded in the audit log). The ERP no longer counts it as received.',
    action: 'Do not enter the receipt again under another number. The ERP clears the cells it wrote for a removed line on its next write to the sheet; if a row remains, check it with the store and remove or correct it. The next update reads the rows again.',
  },
  VALUE_MISMATCH: {
    meaning: 'A quantity or rate in the sheet differs from the same line in the ERP. The ERP kept its own value; the sheet value was not applied.',
    action: 'Compare the line with the original document. If the ERP is wrong (for example a rate of 0), correct it in the ERP; if the sheet is wrong, correct the sheet row.',
  },
  QTY_MISMATCH: {
    meaning: 'The quantity in the sheet differs from the quantity the ERP holds for the same document line. The ERP kept its own quantity.',
    action: 'Check the document and correct whichever is wrong: the document in the ERP or the sheet row.',
  },
  ITEM_CHANGED: {
    meaning: "The sheet lists an item that the ERP document does not have, while one of the document's own items is no longer in the sheet. The item was probably changed in the sheet, so nothing was added.",
    action: 'Decide which item is right, then correct the document in the ERP or change the sheet row back.',
  },
  INDENT_NUMBER_ISSUED_BY_ERP: {
    meaning: 'The ERP now issues indent numbers. These sheet rows use an indent number the ERP has already issued, so they were not imported.',
    action: 'Enter the indent in the ERP, or give the sheet row its own number.',
  },
  PO_NUMBER_ISSUED_BY_ERP: {
    meaning: 'The ERP now issues purchase order numbers. These sheet rows use a PO number the ERP has already issued, so they were not imported.',
    action: 'Enter the purchase order in the ERP, or give the sheet row its own number.',
  },
  REQUIRED: {
    meaning: 'A value that must be filled in is empty in these sheet rows (for example the supplier name, item code or employee ID), so the rows were not imported.',
    action: `Fill in the missing value in the sheet. ${RUN_AGAIN}`,
  },
  REQUIRED_FIELD_MISSING: {
    meaning: 'A value that must be filled in is empty in these sheet rows, or a quantity is 0 or less (for example the quantity, item code or document number of an indent or PO line, or the department of a machine), so the rows were not imported.',
    action: `Fill in the missing value, or the right quantity, in the sheet. ${RUN_AGAIN}`,
  },
  DEPARTMENT_NOT_FOUND: {
    meaning: 'These machines name a department that does not exist in the ERP. A machine is only added under an existing department, so these rows were not imported.',
    action: `Create the department in Supporting Masters with exactly the name used in the sheet, or correct the department name in the sheet. ${RUN_AGAIN}`,
  },
  LOOKUP_CREATE_FAILED: {
    meaning: 'A list value from the sheet (such as a type, cost centre or machine) could not be added to the ERP.',
    action: `Check the value in the sheet for a spelling that clashes with an existing value and correct it. ${RUN_AGAIN}`,
  },
  ROW_FAILED: {
    meaning: 'The ERP met an unexpected error while saving these sheet rows, so they were not saved. The message on each row gives the reason.',
    action: 'Correct the value the message points to (for example a number far too large), then run the update again. If a row keeps failing, pass the message on to whoever maintains the ERP.',
  },
  MISSING_COLUMN: {
    meaning: 'A column the ERP needs is missing from the sheet, or its heading was renamed, so the whole sheet was skipped.',
    action: 'Restore the column heading in the sheet exactly as it was (the message lists the headings that were found), then run the update again.',
  },
  SHEET_FAILED: {
    meaning: 'The whole sheet could not be read or saved during the update, so nothing from it was applied.',
    action: 'Run the update again. If it fails again, read the message, and check the internet connection and that the sheet is still shared with the ERP.',
  },
  DUPLICATE_KEY: {
    meaning: 'The same item code appears on more than one row of the sheet. The first row was used and the repeated rows were ignored.',
    action: 'Remove or correct the repeated rows in the sheet.',
  },
  INVALID_UNIT: {
    meaning: 'The Unit cell of these items does not hold a unit of measure (it shows, for example, a date or a number). The items kept their existing unit.',
    action: 'Correct the Unit cell in the sheet, for example to NOS or KG.',
  },
  USER_INACTIVE: {
    meaning: 'These people from the sheet were added to the ERP as inactive users with view-only access. They cannot sign in yet.',
    action: 'If they need the ERP, activate their account, give them the right role and set a password in user administration.',
  },
};

const UNKNOWN: IssueText = {
  meaning: 'The update recorded a problem with these sheet rows.',
  action: 'Open the rows to read the message on each one, correct the sheet or the ERP, then mark them resolved.',
};

/** The plain-language meaning of an issue code on a sheet, and the action it calls for. */
export function issueText(code: string, sheet: string): IssueText {
  if (!Object.prototype.hasOwnProperty.call(TEXTS, code)) return UNKNOWN;
  const entry = TEXTS[code]!;
  return typeof entry === 'function' ? entry(sheet) : entry;
}
