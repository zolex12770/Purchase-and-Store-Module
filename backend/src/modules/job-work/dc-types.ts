/**
 * DC Type of a Job Work outward (package p3-jw): which challan the goods travel under, and so
 * which document prints. One mapping, read by the API, the forms and the print dialog.
 *
 *   JOB_WORK_ANNEXURE_II  Job work challan, Annexure-II (Rule 45 / Rule 55 CGST): statutory, the
 *                         job worker's GSTIN, state and address must be on the linked supplier.
 *   JOB_WORK_DC           Job work delivery challan: statutory, same requirement.
 *   RETURNABLE_GATE_PASS  Returnable gate pass cum delivery challan (tools, dies, repairs):
 *                         prints blanks for the party details the supplier record lacks.
 *
 * A sheet row has no DC Type of its own: it takes its module's default.
 */
import { ValidationError } from '../../core/errors.js';
import type { JwRefModule } from './refcodes.js';

export type DcType = 'JOB_WORK_ANNEXURE_II' | 'JOB_WORK_DC' | 'RETURNABLE_GATE_PASS';

export const DC_TYPES: Record<DcType, { label: string; document: 'annexure-ii' | 'challan' | 'gate-pass'; statutory: boolean; description: string }> = {
  JOB_WORK_ANNEXURE_II: {
    label: 'Job work challan (Annexure-II)', document: 'annexure-ii', statutory: true,
    description: 'Goods sent to a job worker for processing (Rule 45 / Rule 55 CGST). Needs the job worker\'s GSTIN, state and address.',
  },
  JOB_WORK_DC: {
    label: 'Job work delivery challan', document: 'challan', statutory: true,
    description: 'Delivery challan for goods sent for processing and return. Needs the job worker\'s GSTIN, state and address.',
  },
  RETURNABLE_GATE_PASS: {
    label: 'Returnable gate pass', document: 'gate-pass', statutory: false,
    description: 'Returnable gate pass cum delivery challan (tools, dies, repairs, samples).',
  },
};

export const DC_TYPES_BY_MODULE: Record<JwRefModule, DcType[]> = {
  conversion: ['JOB_WORK_ANNEXURE_II', 'JOB_WORK_DC'],
  fms: ['JOB_WORK_ANNEXURE_II', 'JOB_WORK_DC'],
  rgp: ['RETURNABLE_GATE_PASS', 'JOB_WORK_ANNEXURE_II'],
};

export const DEFAULT_DC_TYPE: Record<JwRefModule, DcType> = {
  conversion: 'JOB_WORK_ANNEXURE_II',
  fms: 'JOB_WORK_ANNEXURE_II',
  rgp: 'RETURNABLE_GATE_PASS',
};

/** The DC Type a form posted, checked against its module; null/undefined -> the default. */
export function dcTypeFor(module: JwRefModule, raw: string | null | undefined): DcType {
  if (raw === null || raw === undefined || raw === '') return DEFAULT_DC_TYPE[module];
  if (!(DC_TYPES_BY_MODULE[module] as string[]).includes(raw)) {
    throw ValidationError(`DC Type ${raw} is not used for this kind of outward.`, [
      { field: 'dc_type', message: `Use ${DC_TYPES_BY_MODULE[module].join(' or ')}.` },
    ]);
  }
  return raw as DcType;
}

export function dcTypeOptions() {
  return {
    types: (Object.keys(DC_TYPES) as DcType[]).map((k) => ({ value: k, ...DC_TYPES[k] })),
    byModule: DC_TYPES_BY_MODULE,
    defaults: DEFAULT_DC_TYPE,
  };
}
