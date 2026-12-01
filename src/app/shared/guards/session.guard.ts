import { inject } from '@angular/core';
import { CanActivateFn, Router } from '@angular/router';
import { AuthService, safeReturnUrl } from '../services/auth.service';

// These guards only choose which screen to show. The server checks every action.
export const signedInGuard: CanActivateFn = async (_route, state) => {
  const auth = inject(AuthService), router = inject(Router); await auth.initialize();
  return auth.isLoggedIn() || router.createUrlTree(['/login'], { queryParams: { returnUrl: safeReturnUrl(state?.url) } });
};
export const adminGuard: CanActivateFn = async () => {
  const auth = inject(AuthService), router = inject(Router); await auth.initialize();
  return auth.getCurrentUser()?.role === 'super_admin' || router.createUrlTree([auth.isLoggedIn() ? '/access' : '/login']);
};
