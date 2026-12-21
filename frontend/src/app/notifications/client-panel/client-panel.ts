import { DatePipe } from '@angular/common';
import { Component, computed, inject, input, OnInit } from '@angular/core';
import { NotificationStore } from '../notification-store';

/** Pretends to be one browser: one user, connected to one worker. */
@Component({
  imports: [DatePipe],
  selector: 'app-client-panel',
  styleUrl: './client-panel.css',
  templateUrl: './client-panel.html',
  // Each panel gets its own store, and so its own connection.
  providers: [NotificationStore],
})
export class ClientPanel implements OnInit {
  readonly label = input.required<string>();
  readonly userId = input.required<string>();
  /** Proxy prefix, `/w1` or `/w2`. */
  readonly baseUrl = input.required<string>();

  protected readonly store = inject(NotificationStore);
  protected readonly connected = computed(() => this.store.status() !== 'disconnected');

  ngOnInit(): void {
    this.connect();
  }

  protected connect(): void {
    this.store.connect({ baseUrl: this.baseUrl(), userId: this.userId() });
  }

  protected toggleConnection(): void {
    if (this.connected()) this.store.disconnect();
    else this.connect();
  }

  protected markRead(id: string): void {
    this.store.markRead(id).catch((error) => console.error('Could not mark as read', error));
  }
}
