/**
 * An ontology that states no licence, or whose licence nobody involved knows. The header says so in words made for it,
 * SPDX's NONE ("contains no licence information") and NOASSERTION ("could not be determined"), as a rights statement
 * and never as dcterms:license: a tool that looks for a licence must not find one.
 */
export type LicenseStatus = 'none' | 'unknown';

const SPDX = 'http://spdx.org/rdf/terms#';
export const LICENSE_STATUS_IRI: Readonly<Record<LicenseStatus, string>> = { none: `${SPDX}none`, unknown: `${SPDX}noassertion` };
export const LICENSE_STATUSES = Object.keys(LICENSE_STATUS_IRI) as LicenseStatus[];

export const isLicenseStatus = (v: unknown): v is LicenseStatus => typeof v === 'string' && Object.hasOwn(LICENSE_STATUS_IRI, v);

/** The status an address in the header stands for, if it is one of the two. */
export const licenseStatusOf = (iri: string): LicenseStatus | undefined => LICENSE_STATUSES.find((k) => LICENSE_STATUS_IRI[k] === iri);

/** What having no licence means, for whoever reads the ontology or looks after it. */
export const LICENSE_STATUS_TEXT: Readonly<Record<LicenseStatus, string>> = {
  none: 'None stated. You can read this ontology, but nobody has said that you may copy, change or build on it. Ask its owners before you do.',
  unknown: 'Not known. Nobody has been able to say which licence this ontology is under. Find out from its owners before you copy, change or build on it.',
};
