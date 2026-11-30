import { Controller, Get, HttpCode, Inject, Param, ParseUUIDPipe, Post, Req } from '@nestjs/common';
import { authOf, type AuthedRequest } from '../auth/auth-context.js';
import { Authenticated } from '../policy/decorators.js';
import { NotificationsService } from './notifications.service.js';

/** Le centre de notifications est personnel : chacun ne lit que les siennes. */
@Controller('notifications')
export class NotificationsController {
  constructor(@Inject(NotificationsService) private readonly notifications: NotificationsService) {}

  @Get()
  @Authenticated()
  async list(@Req() request: AuthedRequest) {
    const { userId } = authOf(request);
    const [items, unread] = await Promise.all([
      this.notifications.list(userId),
      this.notifications.unreadCount(userId),
    ]);
    return { items, unread };
  }

  @Post('read-all')
  @Authenticated()
  @HttpCode(204)
  async readAll(@Req() request: AuthedRequest) {
    await this.notifications.markAllRead(authOf(request).userId);
  }

  @Post(':id/read')
  @Authenticated()
  @HttpCode(204)
  async read(@Req() request: AuthedRequest, @Param('id', ParseUUIDPipe) id: string) {
    await this.notifications.markRead(authOf(request).userId, id);
  }
}
