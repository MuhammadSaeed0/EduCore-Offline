import { HttpClient } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { Observable } from 'rxjs';
import { CurrentUser } from '../auth.service';

/** What the first run on a device asks for. */
export interface FirstRunInput {
  centreName: string;
  fullName: string;
  email: string | null;
  phone: string | null;
  password: string;
}

/** When the data on this device was last saved to a backup file. */
export interface LocalBackupStatus {
  lastBackupAtUtc: string | null;
  lastBackupBy: string | null;
  overdue: boolean;
}

/** The parts of the app that only exist because the data lives on this device. */
@Injectable({ providedIn: 'root' })
export class LocalDataApi {
  private readonly http = inject(HttpClient);

  /** Creates the centre and its manager on a new device, and signs the manager in. */
  setUp(input: FirstRunInput): Observable<CurrentUser> {
    return this.http.post<CurrentUser>('/api/local/setup', input);
  }

  backupStatus(): Observable<LocalBackupStatus> {
    return this.http.get<LocalBackupStatus>('/api/local/backup');
  }

  /** Replaces every record on this device with the backup file. Everyone is signed out. */
  restore(file: Blob): Observable<void> {
    return this.http.post<void>('/api/local/restore', file);
  }
}
