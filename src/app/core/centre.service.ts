import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { Injectable, inject, signal } from '@angular/core';
import { Observable, catchError, map, of, shareReplay, tap } from 'rxjs';
import { CentreBranding, defaultBranding } from './branding';

export interface CentreInfo {
  slug: string;
  name: string;
  currency: string;
  primaryHostName: string | null;
  phone: string | null;
  address: string | null;
  /** Keys of the features that are on. For display only: the API enforces them. */
  features: string[];
  /** The centre's colours, layout, pictures and receipt footer, as they apply now. */
  branding: CentreBranding;
}

/** Why the database on this device could not open. */
export type DatabaseProblem = 'unsupported' | 'busy' | 'newer_schema' | 'failed';

export type CentreLookup =
  | { kind: 'ok'; centre: CentreInfo }
  /** First run on this device: no centre yet. */
  | { kind: 'setup' }
  | { kind: 'database'; problem: DatabaseProblem }
  | { kind: 'offline' };

const databaseProblems: readonly DatabaseProblem[] = [
  'unsupported',
  'busy',
  'newer_schema',
  'failed',
];

/** Loads the centre kept on this device, or learns that it has not been set up yet. */
@Injectable({ providedIn: 'root' })
export class CentreService {
  private readonly http = inject(HttpClient);

  /** The centre of this domain, once loaded. */
  readonly centre = signal<CentreInfo | null>(null);

  /** Always false here: this copy has no platform administration site. */
  readonly isPlatform = signal(false);

  private lookup: Observable<CentreLookup> | null = null;

  /** Whether a feature is on for this centre (false until the centre is loaded). */
  hasFeature(key: string): boolean {
    return this.centre()?.features.includes(key) ?? false;
  }

  /** The centre of this domain; loaded once and shared. */
  current(): Observable<CentreLookup> {
    const known = this.centre();
    this.lookup ??= known ? of<CentreLookup>({ kind: 'ok', centre: known }) : this.load();
    return this.lookup;
  }

  /** Loads the centre again, e.g. after its features were switched. */
  refresh(): Observable<CentreLookup> {
    this.lookup = this.load();
    return this.lookup;
  }

  private load(): Observable<CentreLookup> {
    return this.http.get<CentreInfo>('/api/centre').pipe(
      map((centre) => ({
        ...centre,
        phone: centre.phone ?? null,
        address: centre.address ?? null,
        branding: { ...defaultBranding, ...centre.branding },
      })),
      tap((centre) => this.centre.set(centre)),
      map((centre): CentreLookup => ({ kind: 'ok', centre })),
      catchError((error: HttpErrorResponse) => {
        const code = (error.error as { code?: string } | null)?.code;
        if (error.status === 404 && code === 'not_set_up') {
          return of<CentreLookup>({ kind: 'setup' });
        }
        const problem = code?.startsWith('database_') ? code.slice('database_'.length) : null;
        if (error.status === 503 && databaseProblems.includes(problem as DatabaseProblem)) {
          return of<CentreLookup>({ kind: 'database', problem: problem as DatabaseProblem });
        }
        return of<CentreLookup>({ kind: 'offline' });
      }),
      shareReplay(1),
    );
  }
}
