import { Body, Controller, Get, HttpCode, Inject, Post, Req, Res } from '@nestjs/common';
import type { Response } from 'express';
import { z } from 'zod';
import { parse } from '../common/validate.js';
import { loadEnv } from '../config/env.js';
import { Authenticated, Public, SessionOnly } from '../policy/decorators.js';
import { allows, ACTIONS } from '../policy/permissions.js';
import { authOf, SESSION_COOKIE, type AuthedRequest } from './auth-context.js';
import { AuthService, type LoginResult } from './auth.service.js';

const loginSchema = z.object({
  email: z.string().email().max(254),
  password: z.string().min(1).max(200),
});
const codeSchema = z.object({ code: z.string().regex(/^\d{6}$/) });
const passwordSchema = z.object({
  current: z.string().min(1).max(200),
  next: z.string().min(1).max(200),
});

function cookieSecure(): boolean {
  const env = loadEnv();
  return env.COOKIE_SECURE === undefined
    ? env.NODE_ENV === 'production'
    : env.COOKIE_SECURE === 'true';
}

function setSession(response: Response, result: LoginResult): void {
  const maxAge = result.stage === 'full' ? loadEnv().SESSION_TTL_HOURS * 3_600_000 : 600_000;
  response.cookie(SESSION_COOKIE, result.token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: cookieSecure(),
    path: '/',
    maxAge,
  });
}

@Controller('auth')
export class AuthController {
  constructor(@Inject(AuthService) private readonly auth: AuthService) {}

  @Post('login')
  @Public()
  @HttpCode(200)
  async login(@Body() body: unknown, @Res({ passthrough: true }) response: Response) {
    const { email, password } = parse(loginSchema, body);
    const result = await this.auth.login(email, password);
    setSession(response, result);
    return { stage: result.stage, csrfToken: result.csrfToken };
  }

  @Get('me')
  @SessionOnly()
  async me(@Req() request: AuthedRequest) {
    const ctx = authOf(request);
    const profile = await this.auth.profile(ctx);
    return {
      ...profile,
      permissions:
        ctx.stage === 'full' ? ACTIONS.filter((action) => allows(ctx.roles, action)) : [],
    };
  }

  @Post('totp/enrol')
  @SessionOnly()
  @HttpCode(200)
  startEnrol(@Req() request: AuthedRequest) {
    return this.auth.startEnrol(authOf(request));
  }

  @Post('totp/enrol/confirm')
  @SessionOnly()
  @HttpCode(200)
  async confirmEnrol(
    @Req() request: AuthedRequest,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: Response,
  ) {
    const result = await this.auth.confirmEnrol(authOf(request), parse(codeSchema, body).code);
    setSession(response, result);
    return { stage: result.stage, csrfToken: result.csrfToken };
  }

  @Post('totp/verify')
  @SessionOnly()
  @HttpCode(200)
  async verify(
    @Req() request: AuthedRequest,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: Response,
  ) {
    const result = await this.auth.verifyCode(authOf(request), parse(codeSchema, body).code);
    setSession(response, result);
    return { stage: result.stage, csrfToken: result.csrfToken };
  }

  @Post('logout')
  @SessionOnly()
  @HttpCode(204)
  async logout(@Req() request: AuthedRequest, @Res({ passthrough: true }) response: Response) {
    await this.auth.logout(authOf(request));
    response.clearCookie(SESSION_COOKIE, { path: '/' });
  }

  @Post('password')
  @Authenticated()
  @HttpCode(204)
  async password(@Req() request: AuthedRequest, @Body() body: unknown) {
    const ctx = authOf(request);
    const { current, next } = parse(passwordSchema, body);
    await this.auth.changePassword(ctx, current, next);
  }
}
