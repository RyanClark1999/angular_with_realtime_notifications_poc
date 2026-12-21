import { Component } from '@angular/core';
import { ClientPanel } from './notifications/client-panel/client-panel';
import { Sender } from './notifications/sender/sender';

@Component({
  imports: [ClientPanel, Sender],
  selector: 'app-root',
  styleUrl: './app.css',
  templateUrl: './app.html',
})
export class App {}
