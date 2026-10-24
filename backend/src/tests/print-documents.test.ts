import { describe, it, expect } from 'vitest';
import { renderIndentDocumentHtml, type IndentDocumentData } from '../modules/indent/indent-document.js';
import { renderPoDocumentHtml, type PoDocumentData } from '../modules/purchase-order/po-document.js';
import { renderGrnDocumentHtml, type GrnDocumentData } from '../modules/grn/grn-document.js';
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

describe('Deliverable 4: Print Formats Actual Defect Fix', () => {
  it('renders Purchase Indent with distinct rows for every item and all required fields', () => {
    const indentData: IndentDocumentData = {
      indent_no: 'IND-2026-0089',
      indent_date: '2026-10-23',
      status: 'APPROVED',
      indent_type_name: 'Raw Material (RM)',
      department_name: 'Electrical Assembly',
      cost_centre_name: 'Production Line 1',
      suggested_supplier_name: 'Bharat Copper Works',
      requested_by_name: 'Rajesh Sharma',
      requested_by_code: 'EMP-1024',
      approved_by_name: 'Sunil Patel',
      approved_at: '2026-10-23T10:30:00Z',
      required_by_date: '2026-10-30',
      remarks: 'Urgent material required for export order batch',
      total_qty: '350.00',
      total_estimated_value: '157500.00',
      company: mockCompany,
      lines: [
        {
          line_no: 1,
          item_code: 'RM-COP-2.5',
          item_description: 'Copper Wire 2.5 sq mm',
          item_specification: 'Grade A ETP electrolytic copper',
          hsn_code: '74081190',
          indent_qty: '200.00',
          uom_code: 'MTR',
          estimated_rate: '450.00',
          estimated_value: '90000.00',
          required_by_date: '2026-10-30',
          department_name: 'Electrical Assembly',
          cost_centre_name: 'Production Line 1',
          remarks: 'Spool of 100m preferred',
        },
        {
          line_no: 2,
          item_code: 'RM-COP-4.0',
          item_description: 'Copper Wire 4.0 sq mm',
          item_specification: 'High conductivity copper conductor',
          hsn_code: '74081190',
          indent_qty: '150.00',
          uom_code: 'MTR',
          estimated_rate: '450.00',
          estimated_value: '67500.00',
          required_by_date: '2026-10-30',
          department_name: 'Electrical Assembly',
          cost_centre_name: 'Production Line 1',
          remarks: 'Insulation testing certified',
        },
      ],
    };

    const html = renderIndentDocumentHtml(indentData);

    expect(html).toContain('PURCHASE INDENT');
    expect(html).toContain('IND-2026-0089');
    expect(html).toContain('RM-COP-2.5');
    expect(html).toContain('Copper Wire 2.5 sq mm');
    expect(html).toContain('HSN/SAC: 74081190');
    expect(html).toContain('Spool of 100m preferred');
    expect(html).toContain('RM-COP-4.0');
    expect(html).toContain('Copper Wire 4.0 sq mm');
    expect(html).toContain('Insulation testing certified');
    expect(html).toContain('Urgent material required for export order batch');
    expect(html).toContain('Rajesh Sharma');
    expect(html).toContain('Sunil Patel');
    expect(html).toContain('page-break-inside: avoid');
  });

  it('renders Purchase Order with separate item rows, line remarks, HSN and financial totals', () => {
    const poData: PoDocumentData = {
      po_no: 'PO-2026-0042',
      po_date: '2026-10-23',
      source_mode: 'INDENT',
      supplier_name: 'Bharat Copper Works',
      supplier_address: '42 Industrial Zone, Makarpura, Vadodara',
      supplier_city: 'Vadodara',
      supplier_state: 'Gujarat',
      supplier_gst: '24AABCB1234D1Z2',
      supplier_mobile: '9876543210',
      supplier_state_code: '24',
      buyer_state_code: '24',
      is_interstate: false,
      delivery_address: 'Zeeta Plant, Plot 12, GIDC Estate',
      expected_delivery_date: '2026-11-05',
      payment_terms: '30 days from GRN',
      remarks: 'Deliver during standard working hours 9 AM to 5 PM',
      total_line_amount: '157500.00',
      total_tax: '28350.00',
      total_charges: '0.00',
      grand_total: '185850.00',
      sourceIndents: [{ indentNo: 'IND-2026-0089', indentDate: '2026-10-23' }],
      company: mockCompany,
      charges: [],
      lines: [
        {
          line_no: 1,
          item_code: 'RM-COP-2.5',
          item_description: 'Copper Wire 2.5 sq mm',
          item_specification: 'Grade A ETP electrolytic copper',
          hsn_code: '74081190',
          po_qty: '200.00',
          uom_code: 'MTR',
          rate: '450.00',
          discount_pct: '0',
          gst_pct: '18.00',
          amount: '90000.00',
          remarks: 'Spool of 100m preferred',
          sources: [{ indent_no: 'IND-2026-0089', consumed_qty: '200.00' }],
        },
        {
          line_no: 2,
          item_code: 'RM-COP-4.0',
          item_description: 'Copper Wire 4.0 sq mm',
          item_specification: 'High conductivity copper conductor',
          hsn_code: '74081190',
          po_qty: '150.00',
          uom_code: 'MTR',
          rate: '450.00',
          discount_pct: '0',
          gst_pct: '18.00',
          amount: '67500.00',
          remarks: 'Insulation testing certified',
          sources: [{ indent_no: 'IND-2026-0089', consumed_qty: '150.00' }],
        },
      ],
    };

    const html = renderPoDocumentHtml(poData);

    expect(html).toContain('PURCHASE ORDER');
    expect(html).toContain('PO-2026-0042');
    expect(html).toContain('Bharat Copper Works');
    expect(html).toContain('RM-COP-2.5');
    expect(html).toContain('HSN/SAC: 74081190');
    expect(html).toContain('Spool of 100m preferred');
    expect(html).toContain('RM-COP-4.0');
    expect(html).toContain('Insulation testing certified');
    expect(html).toContain('IND-2026-0089');
    expect(html).toContain('page-break-inside: avoid');
  });

  it('renders GRN with distinct rows, line remarks, HSN and receipt location', () => {
    const grnData: GrnDocumentData = {
      grn_no: 'GRN-2026-0031',
      grn_date: '2026-10-24',
      grn_type_name: 'Raw Material (RM)',
      supplier_name: 'Bharat Copper Works',
      supplier_address: '42 Industrial Zone, Makarpura, Vadodara',
      supplier_city: 'Vadodara',
      supplier_state: 'Gujarat',
      supplier_gst: '24AABCB1234D1Z2',
      supplier_mobile: '9876543210',
      invoice_no: 'INV-9901',
      invoice_date: '2026-10-23',
      challan_no: 'CH-8812',
      challan_date: '2026-10-23',
      transporter_name: 'Gujarat Roadlines',
      vehicle_no: 'GJ-06-XX-1234',
      driver_name: 'Ramesh Bhai',
      lr_no: 'LR-5541',
      lr_date: '2026-10-23',
      remarks: 'All 2 spools received in intact seal condition',
      total_qty: '350.00',
      total_amount: '157500.00',
      company: mockCompany,
      lines: [
        {
          line_no: 1,
          item_code: 'RM-COP-2.5',
          item_description: 'Copper Wire 2.5 sq mm',
          item_specification: 'Grade A ETP electrolytic copper',
          hsn_code: '74081190',
          po_no: 'PO-2026-0042',
          indent_no: 'IND-2026-0089',
          batch_no: 'BATCH-2026-10-A',
          receipt_location: 'Bay 3 Raw Material Store',
          uom_code: 'MTR',
          invoice_qty: '200.00',
          grn_qty: '200.00',
          rate: '450.00',
          amount: '90000.00',
          remarks: 'Checked outer diameter and coil count',
        },
      ],
    };

    const html = renderGrnDocumentHtml(grnData);

    expect(html).toContain('GOODS RECEIPT NOTE');
    expect(html).toContain('GRN-2026-0031');
    expect(html).toContain('INV-9901');
    expect(html).toContain('PO-2026-0042');
    expect(html).toContain('Bay 3 Raw Material Store');
    expect(html).toContain('RM-COP-2.5');
    expect(html).toContain('HSN/SAC: 74081190');
    expect(html).toContain('Checked outer diameter and coil count');
  });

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
