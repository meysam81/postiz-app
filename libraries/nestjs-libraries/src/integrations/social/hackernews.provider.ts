import {
  AuthTokenDetails,
  PostDetails,
  PostResponse,
  SocialProvider,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import { makeId } from '@gitroom/nestjs-libraries/services/make.is';
import { HackerNewsSettingsDto } from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/hackernews.dto';
import { SocialAbstract } from '@gitroom/nestjs-libraries/integrations/social.abstract';
import { stripHtmlValidation } from '@gitroom/helpers/utils/strip.html.validation';
import * as cheerio from 'cheerio';

export class HackerNewsProvider
  extends SocialAbstract
  implements SocialProvider
{
  identifier = 'hackernews';
  name = 'Hacker News';
  isBetweenSteps = false;
  scopes = [];
  editor = 'normal' as const;
  dto = HackerNewsSettingsDto;

  maxLength() {
    return 5000;
  }

  async refreshToken(refreshToken: string): Promise<AuthTokenDetails> {
    // HackerNews doesn't use OAuth, uses cookie-based auth
    // The refreshToken is the username and password separated by ':'
    const [username, password] = Buffer.from(refreshToken, 'base64')
      .toString()
      .split(':');
    return this.authenticate({ code: username, codeVerifier: password });
  }

  async generateAuthUrl() {
    const state = makeId(6);
    return {
      url: 'hackernews-custom-auth',
      codeVerifier: '',
      state,
    };
  }

  async customFields() {
    return [
      {
        key: 'username',
        label: 'Username',
        type: 'text' as const,
        validation: '^[a-zA-Z0-9_-]+$',
      },
      {
        key: 'password',
        label: 'Password',
        type: 'password' as const,
        validation: '.+',
      },
    ];
  }

  async authenticate(params: {
    code: string;
    codeVerifier: string;
  }): Promise<AuthTokenDetails> {
    const username = params.code;
    const password = params.codeVerifier;

    // Login to HackerNews
    const response = await fetch('https://news.ycombinator.com/login', {
      method: 'POST',
      headers: {
        'User-Agent':
          'Mozilla/5.0 (X11; Linux x86_64; rv:127.0) Gecko/20100101 Firefox/127.0',
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept:
          'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
      },
      body: new URLSearchParams({
        goto: 'news',
        acct: username,
        pw: password,
      }),
      redirect: 'manual',
    });

    const cookies = response.headers.get('set-cookie');
    if (!cookies || !cookies.includes('user=')) {
      throw new Error('Authentication failed. Invalid username or password.');
    }

    // Extract the user cookie
    const userCookie = cookies
      .split(';')
      .find((c) => c.trim().startsWith('user='));

    if (!userCookie) {
      throw new Error('Authentication failed. No session cookie received.');
    }

    // Store credentials as base64 for refresh
    const refreshToken = Buffer.from(`${username}:${password}`).toString(
      'base64'
    );

    return {
      id: username,
      name: username,
      accessToken: userCookie.split('=')[1],
      refreshToken,
      picture: '',
      username,
    };
  }

  private async getFormTokens(
    accessToken: string
  ): Promise<{ fnid: string; fnop: string }> {
    const response = await fetch('https://news.ycombinator.com/submitlink', {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (X11; Linux x86_64; rv:127.0) Gecko/20100101 Firefox/127.0',
        Cookie: `user=${accessToken}`,
        Accept:
          'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
      },
    });

    const html = await response.text();
    const $ = cheerio.load(html);

    const fnid = $('input[name="fnid"]').attr('value');
    const fnop = $('input[name="fnop"]').attr('value');

    if (!fnid || !fnop) {
      throw new Error('Failed to get form tokens. User may not be logged in.');
    }

    return { fnid, fnop };
  }

  private async submitLink(
    accessToken: string,
    title: string,
    url: string
  ): Promise<{ id: string; url: string }> {
    const { fnid, fnop } = await this.getFormTokens(accessToken);

    const response = await fetch('https://news.ycombinator.com/r', {
      method: 'POST',
      headers: {
        'User-Agent':
          'Mozilla/5.0 (X11; Linux x86_64; rv:127.0) Gecko/20100101 Firefox/127.0',
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: `user=${accessToken}`,
        Accept:
          'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
        Referer: 'https://news.ycombinator.com/submitlink',
      },
      body: new URLSearchParams({
        fnid,
        fnop,
        title,
        url,
      }),
      redirect: 'manual',
    });

    // HackerNews redirects to the submitted item
    const location = response.headers.get('location');
    if (!location) {
      const body = await response.text();
      // Check for errors in the response
      if (body.includes('error')) {
        const $ = cheerio.load(body);
        const error = $('.error').text() || 'Submission failed';
        throw new Error(error);
      }
      throw new Error('Submission failed. No redirect location received.');
    }

    // Extract item ID from location (e.g., /item?id=12345)
    const match = location.match(/id=(\d+)/);
    if (!match) {
      throw new Error('Failed to extract item ID from redirect location.');
    }

    const itemId = match[1];
    const itemUrl = `https://news.ycombinator.com/item?id=${itemId}`;

    return { id: itemId, url: itemUrl };
  }

  private async postComment(
    accessToken: string,
    parentId: string,
    text: string
  ): Promise<{ id: string; url: string }> {
    // Strip HTML tags from the comment text
    const cleanText = stripHtmlValidation('normal', text, true);

    // First, get the item page to extract the form token
    const itemResponse = await fetch(
      `https://news.ycombinator.com/item?id=${parentId}`,
      {
        headers: {
          'User-Agent':
            'Mozilla/5.0 (X11; Linux x86_64; rv:127.0) Gecko/20100101 Firefox/127.0',
          Cookie: `user=${accessToken}`,
          Accept:
            'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
        },
      }
    );

    const itemHtml = await itemResponse.text();
    const $ = cheerio.load(itemHtml);

    // Find the comment form (it's usually the first form with textarea)
    const hmac = $('input[name="hmac"]').first().attr('value');
    const parent = $('input[name="parent"]').first().attr('value');

    if (!hmac || !parent) {
      throw new Error(
        'Failed to get comment form tokens. User may not be logged in or unable to comment.'
      );
    }

    // Submit the comment
    const response = await fetch('https://news.ycombinator.com/comment', {
      method: 'POST',
      headers: {
        'User-Agent':
          'Mozilla/5.0 (X11; Linux x86_64; rv:127.0) Gecko/20100101 Firefox/127.0',
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: `user=${accessToken}`,
        Accept:
          'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
        Referer: `https://news.ycombinator.com/item?id=${parentId}`,
      },
      body: new URLSearchParams({
        parent,
        hmac,
        text: cleanText,
      }),
      redirect: 'manual',
    });

    // HackerNews redirects to the item page after posting a comment
    const location = response.headers.get('location');
    if (!location) {
      const body = await response.text();
      if (body.includes('error')) {
        const $$ = cheerio.load(body);
        const error = $$('.error').text() || 'Comment posting failed';
        throw new Error(error);
      }
      throw new Error('Comment posting failed. No redirect location received.');
    }

    // The location is usually the item page URL
    // We can't get the exact comment ID easily, so we return the parent item URL
    const commentUrl = location.startsWith('http')
      ? location
      : `https://news.ycombinator.com${location}`;

    return { id: parentId, url: commentUrl };
  }

  async post(
    id: string,
    accessToken: string,
    postDetails: PostDetails<HackerNewsSettingsDto>[]
  ): Promise<PostResponse[]> {
    const [mainPost, ...comments] = postDetails;
    const valueArray: PostResponse[] = [];

    // Submit the main link
    const { id: itemId, url: itemUrl } = await this.submitLink(
      accessToken,
      mainPost.settings.title,
      mainPost.settings.url
    );

    valueArray.push({
      postId: itemId,
      releaseURL: itemUrl,
      id: mainPost.id,
      status: 'published',
    });

    // Post comments (including thread finisher)
    for (const comment of comments) {
      const { id: commentId, url: commentUrl } = await this.postComment(
        accessToken,
        itemId,
        comment.message
      );

      valueArray.push({
        postId: commentId,
        releaseURL: commentUrl,
        id: comment.id,
        status: 'published',
      });
    }

    // Handle thread finisher if enabled
    if (mainPost.settings.active_thread_finisher) {
      try {
        await this.postComment(
          accessToken,
          itemId,
          mainPost.settings.thread_finisher!
        );
      } catch (err) {
        // Silently fail if thread finisher posting fails
        console.error('Thread finisher posting failed:', err);
      }
    }

    return valueArray;
  }
}
