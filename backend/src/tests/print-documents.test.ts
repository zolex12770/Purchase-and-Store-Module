import { describe, it, expect } from 'vitest';
import { renderDirectIssueSlipHtml, type DirectIssueSlipData } from '../modules/inventory/direct-issue-document.js';

const mockCompany = {
  brand: 'ZOLEX',
  tagline: 'Leading the Power Generation',
  name: 'Zeeta Electrical Engineering Pvt. Ltd.',
  address: 'Plot No. 12, GIDC Industrial Estate, Vadodara, Gujarat',
  phone: '+91 265 1234567',
  fax: '',
  gstNo: '24AAACZ1234F1Z5',
  logoDataUri: '',
  poTermsHtml: '<p>Payment within 30 days.</p>',
};

// The Purchase Indent, Purchase Order and GRN formats are tested against the database in
// documents-final.test.ts (p2-docs); their earlier mock-data renderers were replaced.
describe('Deliverable 4: Print Formats Actual Defect Fix', () => {
  it('renders Direct Issue slip with optional destination location when provided, and works cleanly when blank', () => {
    const withLocation: DirectIssueSlipData = {
      issue_no: 'ISS-2026-0012',
      issue_date: '2026-10-23',
      issue_time: '11:15',
      purpose: 'Machine maintenance',
      destination_location: 'Shop Floor Bay 3 Machine #4',
      remarks: 'Routine preventive maintenance issue',
      recipient_name: 'Anil Kumar',
      recipient_employee_code: 'EMP-2005',
      department_name: 'Maintenance',
      cost_centre_name: 'Plant 1 Services',
      total_qty: '5',
      created_by_name: 'Store Keeper',
      company: mockCompany,
      lines: [
        {
          line_no: 1,
          item_code: 'SS-BRG-6204',
          item_description: 'Ball Bearing 6204-2RS',
          uom_code: 'NOS',
          issue_qty: '5',
          hsn_code: '84821010',
          remarks: 'Replaced worn bearing',
        },
      ],
    };

    const htmlWithLoc = renderDirectIssueSlipHtml(withLocation);
    expect(htmlWithLoc).toContain('DIRECT ISSUE SLIP');
    expect(htmlWithLoc).toContain('ISS-2026-0012');
    expect(htmlWithLoc).toContain('Destination Location:');
    expect(htmlWithLoc).toContain('Shop Floor Bay 3 Machine #4');

    const withoutLocation: DirectIssueSlipData = {
      ...withLocation,
      destination_location: '',
    };
    const htmlWithoutLoc = renderDirectIssueSlipHtml(withoutLocation);
    expect(htmlWithoutLoc).toContain('DIRECT ISSUE SLIP');
    expect(htmlWithoutLoc).not.toContain('Destination Location:');
  });
});
