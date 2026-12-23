import { lazy, useEffect, useState } from 'react';
import { Link } from 'react-router';
import type { OntologySummary } from '@concord/shared';
import { BookOpen, Compass, Network, Plus } from 'lucide-react';
import { useOntologies } from '../lib/ontologies';
import { useSession } from '../lib/session';
import { useAdvancedFeatures } from '../lib/advanced';
import { pageChunk, warmOntology } from '../lib/routeChunks';
import { plural, relativeTime, titleCase } from '../lib/format';
import { Page } from '../components/Shell';
import { HealthChip } from '../components/Phase';
import { WaitingSection } from '../components/Waiting';
import { RouteBoundary } from '../components/RouteBoundary';
import { ActivityFeed } from '../components/ActivityFeed';
import { Badge, Button, Card, EmptyState, ErrorCard, Loading, PageHeader, LinkButton } from '../components/ui';

const NewOntologyDialog = lazy(pageChunk('new-ontology', () => import('../components/NewOntologyDialog').then((m) => ({ default: m.NewOntologyDialog }))));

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
function OntologyGroups({ all: every }: { all: OntologySummary[] }) {
  const all = every.filter((o) => !o.archivedAt);
  const archived = every.filter((o) => o.archivedAt);
  const mine = all.filter((o) => o.myRoles?.length);
  const grid = (list: OntologySummary[], heading: 'h2' | 'h3') => (
    <div className="grid gap-4 sm:grid-cols-2">
      {list.map((o) => (
        <OntologyCard key={o.id} o={o} heading={heading} />
      ))}
    </div>
  );
  const shelf = archived.length > 0 && (
    <details>
      <summary className="mb-3 cursor-pointer text-sm text-muted">Archived ({archived.length})</summary>
      {grid(archived, 'h2')}
    </details>
  );
  if (!mine.length) return <div className="space-y-8">{grid(all, 'h2')}{shelf}</div>;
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
      {shelf}
    </div>
  );
}

export function HubPage() {
  useEffect(warmOntology, []);
  const ontologies = useOntologies();
  const { isDemo } = useSession();
  const [open, setOpen] = useState(false);
  const [opened, setOpened] = useState(false);
  const start = () => { setOpen(true); setOpened(true); };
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
            <Button variant="primary" icon={Plus} onClick={start}>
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
                <Button variant="primary" icon={Plus} onClick={start}>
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
      {/* Kept once opened, so closing it by accident loses nothing typed. */}
      {opened && <RouteBoundary><NewOntologyDialog open={open} onClose={() => setOpen(false)} /></RouteBoundary>}
    </Page>
  );
}
