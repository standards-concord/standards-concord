import { useEffect, useId, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import type { GovernanceTemplateId, OntologySummary } from '@concord/shared';
import { BookOpen, Compass, Network, Plus } from 'lucide-react';
import { api } from '../api';
import { useAction, useAsync } from '../lib/hooks';
import { useOntologies } from '../lib/ontologies';
import { useSession } from '../lib/session';
import { useAdvancedFeatures } from '../lib/advanced';
import { warmOntology } from '../lib/routeChunks';
import { plural, relativeTime, titleCase } from '../lib/format';
import { Page } from '../components/Shell';
import { HealthChip } from '../components/Phase';
import { WaitingSection } from '../components/Waiting';
import { ActivityFeed } from '../components/ActivityFeed';
import { DemoAccountNotice } from '../components/DemoAccountNotice';
import { OntologyDetailsFields } from '../components/OntologyDetails';
import { PROFILE_HINT } from '../components/ProfileSetting';
import { Badge, Button, Card, Dialog, EmptyState, ErrorCard, Field, InlineError, Input, Loading, PageHeader, Select, Textarea, LinkButton } from '../components/ui';

function NewOntologyDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const nav = useNavigate();
  const ontologies = useOntologies();
  const templates = useAsync(() => api.governanceTemplates(), []);
  const user = useSession().session?.user;
  const [form, setForm] = useState({ title: '', prefix: '', description: '', domain: '', governanceTemplate: '' as GovernanceTemplateId | '', creditCreator: false, profile: false, turtle: '', namespace: '', license: '' });
  const [fromFile, setFromFile] = useState(false);
  const [fileError, setFileError] = useState<string>();
  const set = (k: keyof typeof form) => (e: { target: { value: string } }) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const create = useAction(async () => {
    const o = await api.createOntology({
      title: form.title.trim(),
      prefix: form.prefix.trim(),
      description: form.description.trim(),
      domain: form.domain.trim() || undefined,
      governanceTemplate: form.governanceTemplate || undefined,
      creditCreator: form.creditCreator,
      profile: form.profile,
      ...(fromFile && { turtle: form.turtle, namespace: form.namespace.trim() || undefined, license: form.license.trim() || undefined }),
    });
    onClose();
    nav(`/o/${o.id}`);
    // In the background: the list counts every ontology, and the new one's first validation can be slow.
    void ontologies.reload();
  });
  const readFile = async (file?: File) => {
    setFileError(undefined);
    if (!file) return;
    setForm((f) => ({ ...f, turtle: '' }));
    // The server's limit is on the whole request, so a little under it.
    if (file.size > 3_500_000) return setFileError('That file is larger than 3.5 MB, which is more than Concord can take.');
    const turtle = await file.text();
    setForm((f) => ({ ...f, turtle }));
  };
  const hintId = useId();
  // A description is needed from the start: without one in the ontology file, every change fails its checks.
  const needed = [!form.title.trim() && 'a title', !form.prefix.trim() && 'a prefix', !form.description.trim() && 'a description', fromFile && !form.turtle.trim() && 'the ontology file'].filter((x): x is string => !!x);
  const missing = needed.length ? `Add ${needed.length > 1 ? `${needed.slice(0, -1).join(', ')} and ${needed[needed.length - 1]}` : needed[0]} to continue.` : undefined;
  const chosen = templates.data?.find((t) => t.templateId === form.governanceTemplate);
  const autoPrefix = (title: string) =>
    title
      .split(/\s+/)
      .filter(Boolean)
      .map((w) => w[0])
      .join('')
      .toLowerCase()
      .slice(0, 6);
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="New ontology"
      footer={
        <>
          {missing && <p id={hintId} className="w-full text-sm text-muted">{missing}</p>}
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" loading={create.pending} disabled={!!missing} aria-describedby={missing ? hintId : undefined} onClick={() => void create.run()}>
            Create ontology
          </Button>
        </>
      }
    >
      <div className="space-y-4">
        <DemoAccountNotice returnTo="/" shared="Anyone trying the demo can act as them, so anyone could run the group of an ontology you create now. Sign in as yourself first to run it yourself.">If you create an ontology with it, nobody can run the group once you sign out or clear this browser’s data.</DemoAccountNotice>
        <OntologyDetailsFields creating value={form} onChange={(field, value) => setForm((f) => ({ ...f, [field]: value, ...(field === 'title' && { prefix: f.prefix && f.prefix !== autoPrefix(f.title) ? f.prefix : autoPrefix(value) }) }))} afterTitle={<Field label={<>Prefix <span className="text-muted">(required)</span></>} hint="Short namespace prefix used in CURIEs, e.g. vol:Shift">
          <Input required aria-required="true" value={form.prefix} onChange={set('prefix')} placeholder="vol" pattern="[a-z][a-z0-9-]*" />
        </Field>} />
        <div className="text-sm">
          <label className="flex items-start gap-2">
            <input type="checkbox" className="mt-0.5 size-4 accent-[var(--accent)]" aria-describedby={`${hintId}-file`} checked={fromFile} onChange={(e) => setFromFile(e.target.checked)} />
            Start from an ontology I already have
          </label>
          <p id={`${hintId}-file`} className="ml-6 text-xs text-muted">Its terms, addresses and metadata are kept. The details above fill in what the file leaves out.</p>
        </div>
        {fromFile && (
          <div className="space-y-4 border-l-2 border-line pl-4">
            <Field label="Choose a file">
              <Input type="file" accept=".ttl,.turtle,.owl,.rdf,.xml,text/turtle,application/rdf+xml" onChange={(e) => void readFile(e.target.files?.[0])} />
            </Field>
            {fileError && <p role="alert" className="text-sm text-danger">{fileError}</p>}
            <Field label="Or paste it here" hint="OWL in Turtle or RDF/XML. Leave SHACL shapes out: Concord writes those from the ontology.">
              <Textarea rows={6} className="font-mono text-xs" value={form.turtle} onChange={set('turtle')} spellCheck={false} />
            </Field>
            <Field label="Licence, if the file has none" hint="The address of the licence people may use the ontology under.">
              <Input value={form.license} onChange={set('license')} list={`${hintId}-licences`} placeholder="https://creativecommons.org/licenses/by/4.0/" />
            </Field>
            <datalist id={`${hintId}-licences`}>
              <option value="https://creativecommons.org/licenses/by/4.0/">Creative Commons Attribution 4.0</option>
              <option value="https://creativecommons.org/publicdomain/zero/1.0/">Creative Commons Zero</option>
              <option value="https://opensource.org/license/mit">MIT</option>
            </datalist>
            <Field label="Namespace (optional)" hint="Only needed if Concord can’t tell which terms are the ontology’s own.">
              <Input value={form.namespace} onChange={set('namespace')} placeholder="https://example.org/vol#" />
            </Field>
          </div>
        )}
        <div className="text-sm">
          <label className="flex items-start gap-2">
            <input type="checkbox" className="mt-0.5 size-4 accent-[var(--accent)]" aria-describedby={`${hintId}-profile`} checked={form.profile} onChange={(e) => setForm((f) => ({ ...f, profile: e.target.checked }))} />
            This is a profile of other vocabularies
          </label>
          <p id={`${hintId}-profile`} className="ml-6 text-xs text-muted">{PROFILE_HINT} You can change this later.</p>
        </div>
        <Field label="Governance policy" hint="W3C Working Group is one of several example templates. You can change any rule on the Governance page.">
          <Select value={form.governanceTemplate} onChange={set('governanceTemplate')} disabled={!templates.data}>
            <option value="">Default</option>
            {templates.data?.map((t) => (
              <option key={t.templateId} value={t.templateId}>
                {t.name}
              </option>
            ))}
          </Select>
        </Field>
        <label className="flex items-start gap-2 text-sm">
          <input
            type="checkbox"
            className="mt-1 size-4 accent-[var(--accent)]"
            checked={form.creditCreator}
            onChange={(e) => setForm((f) => ({ ...f, creditCreator: e.target.checked }))}
            data-testid="credit-creator"
          />
          <span>
            Credit me as the creator
            <span className="block text-xs text-muted">
              {form.creditCreator
                ? `“${user?.name ?? 'Your name'}” is shown publicly on the ontology’s page and in its metadata, before any release.`
                : 'No creator is listed. You can add creators later in the ontology’s metadata.'}
            </span>
          </span>
        </label>
        {templates.error ? <InlineError error={templates.error} /> : null}
        {chosen && <p className="rounded-lg bg-surface-2 p-3 text-xs text-muted">{chosen.description}</p>}
        <InlineError error={create.error} />
      </div>
    </Dialog>
  );
}

/** "3 classes", or "— classes" when the count is withheld. */
const count = (n: number | undefined, one: string, many = `${one}s`) => (n === undefined ? `— ${many}` : plural(n, one, many));

function OntologyCard({ o, heading: Heading }: { o: OntologySummary; heading: 'h2' | 'h3' }) {
  const { now } = useSession();
  return (
    <Link to={`/o/${o.id}`} className="group">
      <Card className="flex h-full flex-col p-5 transition-shadow group-hover:border-line-strong group-hover:shadow-md">
        <div className="flex items-start justify-between gap-2">
          <Heading className="font-semibold group-hover:text-accent">{o.title}</Heading>
          <div className="flex gap-1">
            {o.demo && <Badge tone="warn">Demo</Badge>}
            <Badge tone="outline">{titleCase(o.stage)}</Badge>
          </div>
        </div>
        <p className="mt-2 line-clamp-3 flex-1 text-sm text-muted">{o.description || 'No description yet.'}</p>
        <p className="mt-4 border-t border-line pt-3 text-sm text-muted">
          {/* Counts are withheld while the working draft is reviewed before publishing: show a dash, never "undefined". */}
          {count(o.stats.classes, 'class', 'classes')}, {count(o.stats.properties, 'property', 'properties')}, {count(o.stats.useCases, 'use case')} and{' '}
          {count(o.stats.members, 'member')}.
        </p>
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
          <span className="flex flex-wrap items-center gap-2 text-xs text-muted">
            <HealthChip o={o} />
            <span>Version {o.currentVersion}</span>
            {(o.stats.openChangeRequests ?? 0) > 0 && <span>{plural(o.stats.openChangeRequests!, 'open change')}</span>}
          </span>
          <span className="text-xs text-subtle">Updated {relativeTime(o.updatedAt, now() + (o.clockOffsetMs ?? 0))}</span>
        </div>
      </Card>
    </Link>
  );
}

/** The ontologies this person has a role in come first, under their own heading, then everyone else's. */
function OntologyGroups({ all }: { all: OntologySummary[] }) {
  const mine = all.filter((o) => o.myRoles?.length);
  const grid = (list: OntologySummary[], heading: 'h2' | 'h3') => (
    <div className="grid gap-4 sm:grid-cols-2">
      {list.map((o) => (
        <OntologyCard key={o.id} o={o} heading={heading} />
      ))}
    </div>
  );
  if (!mine.length) return grid(all, 'h2');
  const others = all.filter((o) => !o.myRoles?.length);
  return (
    <div className="space-y-8">
      <section aria-labelledby="your-ontologies">
        <h2 id="your-ontologies" className="mb-3 text-lg font-semibold">
          Your ontologies
        </h2>
        {grid(mine, 'h3')}
      </section>
      {others.length > 0 && (
        <section aria-labelledby="other-ontologies">
          <h2 id="other-ontologies" className="mb-3 text-lg font-semibold">
            Others
          </h2>
          {grid(others, 'h3')}
        </section>
      )}
    </div>
  );
}

export function HubPage() {
  useEffect(warmOntology, []);
  const ontologies = useOntologies();
  const { isDemo } = useSession();
  const [open, setOpen] = useState(false);
  const [advanced] = useAdvancedFeatures();
  return (
    <Page wide>
      <PageHeader
        eyebrow="Open data standards"
        title="Ontologies"
        subtitle="Shared vocabularies designed in the open: use cases first, every change validated, classified and governed."
        actions={
          <>
            {/* Federations are an Advanced feature: linked only with Advanced features on (the pages open from any link). */}
            {advanced && (
              <LinkButton to="/f" icon={Network}>
                Federations
              </LinkButton>
            )}
            <Button variant="primary" icon={Plus} onClick={() => setOpen(true)}>
              New ontology
            </Button>
          </>
        }
      />
      <p className="mb-6 text-sm text-muted">
        <a href="/def" className="hover:text-fg hover:underline">Public list of standards</a>
      </p>
      {isDemo && (
        <Card className="mb-6 flex flex-wrap items-center justify-between gap-3 border-accent/30 bg-accent-soft/60 px-5 py-4">
          <div className="text-sm">
            <strong>Alpha tester?</strong> The guided walkthrough helps you pick a role and try the main flows in about 5 minutes.
          </div>
          <LinkButton to="/alpha" size="sm" variant="primary" icon={Compass}>
              Open walkthrough
            </LinkButton>
        </Card>
      )}
      <WaitingSection />
      <div className="grid gap-8 lg:grid-cols-[1fr_320px]">
        <div>
          {ontologies.error && !ontologies.data ? (
            <ErrorCard error={ontologies.error} onRetry={ontologies.reload} />
          ) : !ontologies.data ? (
            <Loading />
          ) : !ontologies.data.length ? (
            <EmptyState
              icon={BookOpen}
              title="No ontologies yet"
              action={
                <Button variant="primary" icon={Plus} onClick={() => setOpen(true)}>
                  Create the first one
                </Button>
              }
            >
              Start an ontology, then describe use cases to the interviewer or upload a meeting transcript — Concord drafts the terms for you.
            </EmptyState>
          ) : (
            <OntologyGroups all={ontologies.data} />
          )}
        </div>
        <aside>
          <h2 className="mb-2 text-sm font-semibold">Recent activity</h2>
          <Card className="p-2">
            <ActivityFeed limit={10} compact />
          </Card>
        </aside>
      </div>
      <NewOntologyDialog open={open} onClose={() => setOpen(false)} />
    </Page>
  );
}
