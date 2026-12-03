import { Component } from '@angular/core';
import { bootstrapApplication } from '@angular/platform-browser';
import { ActivatedRoute, provideRouter, RouterLink, RouterOutlet } from '@angular/router';
import { provideTasalio } from '@tasalio/browser/angular';
import { track } from '@tasalio/browser';

declare const INGEST: string;

@Component({ selector: 'app-home', imports: [RouterLink], template: '<a id="user" routerLink="/users/42">User</a>' })
class Home {}

@Component({
  selector: 'app-user',
  template: '<h1 id="title">User {{ id }}</h1><button id="buy" (click)="buy()">Buy</button><button id="crash" (click)="crash()">Crash</button>',
})
class User {
  id = '';
  constructor(route: ActivatedRoute) {
    this.id = route.snapshot.paramMap.get('id') ?? '';
  }
  buy() {
    track('bought', { plan: 'pro' });
  }
  crash() {
    throw new Error('component failed');
  }
}

@Component({ selector: 'app-root', imports: [RouterOutlet], template: '<router-outlet />' })
class App {}

bootstrapApplication(App, {
  providers: [
    provideTasalio({ key: 'tsl_pk_e2e', host: INGEST, filterBots: false, flushIntervalMs: 500 }),
    provideRouter([
      { path: '', component: Home },
      { path: 'users/:id', component: User },
    ]),
  ],
});
