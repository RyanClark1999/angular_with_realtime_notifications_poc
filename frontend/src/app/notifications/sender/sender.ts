import { HttpClient } from '@angular/common/http';
import { Component, computed, inject, signal } from '@angular/core';
import { form, FormField, required, submit } from '@angular/forms/signals';
import { firstValueFrom } from 'rxjs';

/** Creates notifications through either worker, like any other part of the app would. */
@Component({
  imports: [FormField],
  selector: 'app-sender',
  styleUrl: './sender.css',
  templateUrl: './sender.html',
})
export class Sender {
  private readonly http = inject(HttpClient);

  protected readonly model = signal({
    text: 'Hello from the sender',
    userA: true,
    userB: false,
    via: '/w1',
  });
  protected readonly sendForm = form(this.model, (path) => {
    required(path.text, { message: 'Enter some text' });
  });
  protected readonly recipients = computed(() => {
    const { userA, userB } = this.model();
    return [userA && 'userA', userB && 'userB'].filter((user) => user !== false);
  });
  protected readonly result = signal('');

  protected send(event: Event): void {
    event.preventDefault();
    submit(this.sendForm, async () => {
      const { text, via } = this.model();
      try {
        await firstValueFrom(
          this.http.post(`${via}/dev/notifications`, { user_ids: this.recipients(), text }),
        );
        this.result.set(`Saved for ${this.recipients().join(' and ')} via ${via}`);
      } catch {
        this.result.set('Failed: is the backend running?');
      }
    });
  }
}
