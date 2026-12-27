import type { OntologyGraph } from '@concord/core';
import type { OntologyProject } from '@concord/shared';
import { LICENSE_STATUS_TEXT } from '@concord/core';
import { config } from '../config.js';
import { knownLicence } from '../licences.js';
import { CITATION_FILE, citationCff, citationOf } from '../public/citation.js';
import { PUBLIC_BASE } from '../public/w3id.js';

/**
 * The files at the top of an ontology's repository, rewritten in every release commit: what someone finds when the
 * repository is opened on GitHub (or anywhere a copy is kept). They are part of Concord's own history, never added
 * on GitHub, because the publisher only ever pushes commits Concord made (githubPublisher.ts).
 */
export function repoFiles(project: OntologyProject, graph: OntologyGraph, release: { version: string; date: string }): Record<string, string | null> {
  const meta = graph.metadata();
  const repository = project.github ? `https://github.com/${project.github.repo}` : undefined;
  // A version's own DOI is minted after its files are written, so the repository names the all-versions one.
  const doi = project.zenodo?.conceptDoi;
  const citation = citationOf(meta, { title: project.title, ontologyIRI: project.ontologyIRI, version: release.version, date: release.date, repository, doi });
  const page = `${config.publicUrl}${PUBLIC_BASE}/${encodeURIComponent(project.slug)}`;
  const group = `${config.webUrl}/o/${project.id}`;
  const licence = knownLicence(meta.license);
  const files: Record<string, string | null> = {
    'README.md': readme(project, meta, { version: release.version, page, group, licenceName: licence?.name, doi }),
    [CITATION_FILE]: citationCff(citation),
    'CONTRIBUTING.md': contributing(project.title, group),
    '.github/ISSUE_TEMPLATE/config.yml': issueConfig(project.title, group),
    '.github/ISSUE_TEMPLATE/problem.yml': problemForm(),
    '.github/ISSUE_TEMPLATE/suggest-a-term.yml': termForm(),
  };
  // GitHub and Zenodo recognise a licence from its full text, so only a licence Concord has the text of gets one.
  // The year is when the ontology was started, so the file doesn't change with every release.
  if (licence) files.LICENSE = licence.text(citation.authors.join(', '), Number((project.createdAt || release.date).slice(0, 4)));
  else if (meta.license) files.LICENSE = `This ontology is published under the licence at ${meta.license}\n`;
  // A licence taken away is taken away from the repository too.
  else files.LICENSE = null;
  // What Zenodo archives each GitHub release as, once its owner switches the repository on there. Only with a licence
  // Zenodo knows by name: otherwise Zenodo reads the repository (and its LICENSE) itself, as it does with no file.
  files['.zenodo.json'] = licence ? zenodoJson(project, meta, citation.authors, licence.spdx) : null;
  return files;
}

const one = (s: string) => s.replace(/\s+/g, ' ').trim();

/**
 * Zenodo's description of each archived version. Only the fields Concord's own .zenodo.json already uses (which
 * Zenodo accepted for its release v0.52.3), as an ontology is a dataset: a field Zenodo doesn't know fails the archive.
 */
function zenodoJson(project: OntologyProject, meta: ReturnType<OntologyGraph['metadata']>, authors: string[], spdx: string) {
  const html = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const description = (meta.description ?? project.description).trim();
  const keywords = ['ontology', ...(project.domain ? [project.domain] : [])];
  const body = {
    upload_type: 'dataset',
    title: one(meta.title ?? project.title),
    description: `<p>${html(description || one(meta.title ?? project.title))}</p><p>Its terms are at <a href="${html(project.ontologyIRI)}">${html(project.ontologyIRI)}</a>.</p>`,
    creators: authors.map((name) => ({ name })),
    license: spdx.toLowerCase(),
    access_right: 'open',
    keywords,
  };
  return `${JSON.stringify(body, null, 2)}
`;
}

function readme(project: OntologyProject, meta: ReturnType<OntologyGraph['metadata']>, o: { version: string; page: string; group: string; licenceName?: string; doi?: string }) {
  const title = one(meta.title ?? project.title);
  const licence = meta.license ? `${o.licenceName ?? meta.license} (${meta.license}). See [LICENSE](LICENSE).` : meta.licenseStatus ? LICENSE_STATUS_TEXT[meta.licenseStatus] : 'No licence is stated, so ask its makers before reusing it.';
  return `# ${title}

${(meta.description ?? project.description).trim()}

- **Latest version:** ${o.version} ([what changed](CHANGELOG.md))
- **Address of its terms:** <${project.ontologyIRI}>
- **Documentation:** <${o.page}>
- **Licence:** ${licence}${o.doi ? `
- **DOI (all versions):** [${o.doi}](https://doi.org/${o.doi})` : ''}

## Use it

The files for each version are in [\`releases/\`](releases/). The current version is [\`ontology.ttl\`](ontology.ttl), in Turtle. Its address also gives it in other formats:

\`\`\`sh
curl -L -H 'Accept: text/turtle' ${project.ontologyIRI}
\`\`\`

To cite it, use [CITATION.cff](CITATION.cff), or **Cite this repository** on GitHub.

## Take part

${title} is developed in the open on Concord, where changes are proposed, discussed and decided: <${o.group}>. To report a problem or suggest a term, open an issue here.

This repository is kept up to date by Concord, so changes made here directly would be lost. See [CONTRIBUTING.md](CONTRIBUTING.md).
`;
}

function contributing(title: string, group: string) {
  return `# Contributing to ${one(title)}

Changes to this ontology are proposed, discussed and decided by its group on Concord: <${group}>. Anyone can read along; ask there to take part.

Issues here are welcome for problems you find and terms you would like added. Someone from the group takes each one to Concord.

Please don't open pull requests: Concord writes every commit in this repository, so a change made here directly would be lost.
`;
}

function issueConfig(title: string, group: string) {
  return `blank_issues_enabled: true
contact_links:
  - name: ${JSON.stringify(`Take part in ${one(title)}`)}
    url: ${JSON.stringify(group)}
    about: Changes are proposed, discussed and decided by the group on Concord.
`;
}

function problemForm() {
  return `name: Report a problem
description: Something in the ontology is wrong, unclear or missing.
labels: [problem]
body:
  - type: input
    id: term
    attributes:
      label: Which term?
      description: Its name or address, if it is about one term.
  - type: textarea
    id: problem
    attributes:
      label: What is wrong?
      description: What you expected, and what you found instead.
    validations:
      required: true
`;
}

function termForm() {
  return `name: Suggest a term
description: Something you need to describe that the ontology has no term for.
labels: [suggestion]
body:
  - type: input
    id: name
    attributes:
      label: What would you call it?
    validations:
      required: true
  - type: textarea
    id: meaning
    attributes:
      label: What does it mean?
      description: One or two sentences, and an example of where you would use it.
    validations:
      required: true
`;
}
