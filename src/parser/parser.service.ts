import axios from 'axios';
import * as cheerio from 'cheerio';
import { IPhoneListItem, ISearchResult } from '../types';
import { baseUrl } from '../server';

export async function getHtml(url: string): Promise<string> {
    const { data } = await axios.get(url, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      },
    });
    return data;
  }

type TDevice = [makerId: number, id: number, name: string, keywords: string, image: string, displayName?: string];

interface IDeviceList {
  makers: Record<string, string>;
  devices: TDevice[];
}

const DEVICE_LIST_TTL_MS = 60 * 60 * 1000;
let deviceList: { data: IDeviceList; expiresAt: number } | undefined;

async function getDeviceList(): Promise<IDeviceList> {
  if (deviceList && deviceList.expiresAt > Date.now()) return deviceList.data;

  // The file name changes when the list is updated; the home page has the current one.
  const home = await getHtml(`${baseUrl}/`);
  const path = home.match(/AUTOCOMPLETE_LIST_URL\s*=\s*"([^"]+)"/)?.[1];
  if (!path) throw new Error('GSMArena device list not found');

  const { data: [makers, devices] } = await axios.get(`${baseUrl}${path}`);
  deviceList = { data: { makers, devices }, expiresAt: Date.now() + DEVICE_LIST_TTL_MS };
  return deviceList.data;
}

function tokenize(text: string): string[] {
  return text.toLowerCase().split(/[\s()/,]+/).filter(Boolean);
}

// A number has to match a whole word ("5" is not "15" or "5G"); other words may
// be the start of one, without cutting a number short ("s2" is not "s24").
function matchesToken(token: string, word: string): boolean {
  if (/^\d+$/.test(word)) return token === word || token === `${word}+`;
  if (!token.startsWith(word)) return false;
  return !(/\d$/.test(word) && /^\d/.test(token.slice(word.length)));
}

export class ParserService {

  

  /**
   * Приватный хелпер для парсинга таблиц на странице stats.php3
   * @param captionText - Текст заголовка таблицы для поиска ('By daily hits' или 'By total favorites')
   */
  private async _parseStatsTable(captionText: string): Promise<IPhoneListItem[]> {
    const html = await getHtml(`${baseUrl}/stats.php3`);
    const $ = cheerio.load(html);
    const topPhones: IPhoneListItem[] = [];

    const table = $(`table:has(caption:contains("${captionText}"))`);

    table.find('tbody tr').each((index, el) => { // <-- Добавляем index для получения ранга
      const link = $(el).find('th a');
      const href = link.attr('href');
      const hitsText = $(el).find('td').last().prev().text().replace(/,/g, '');

      if (href) {
        const slug = href.replace('.php', '');
        topPhones.push({
          rank: index + 1, // <-- ДОБАВЛЕНО: Ранг, начиная с 1
          name: link.text().trim(),
          slug: slug,
          hits: parseInt(hitsText, 10) || 0,
          detail_url: `/${slug}`, // <-- ДОБАВЛЕНО: Ссылка на детальную страницу
        });
      }
    });

    return topPhones;
  }
  
  async getPhonesByBrand(brandSlug: string): Promise<IPhoneListItem[]> {
    const html = await getHtml(`${baseUrl}/${brandSlug}.php`);
    const $ = cheerio.load(html);
    const phones: IPhoneListItem[] = [];

    $('.makers ul li').each((_, el) => {
      const href = $(el).find('a').attr('href');
      if (href) {
        phones.push({
          name: $(el).find('span').text().trim(),
          slug: href.replace('.php', ''),
          imageUrl: $(el).find('img').attr('src'),
          detail_url: `/${href.replace('.php', '')}`,
        });
      }
    });
    
    return phones;
  }
  
  async getLatestPhones(): Promise<IPhoneListItem[]> {
    // new.php3 is gone, so read the "Latest devices" box on the home page.
    const html = await getHtml(`${baseUrl}/`);
    const $ = cheerio.load(html);
    const phones: IPhoneListItem[] = [];

    $('h4:contains("Latest devices")').parent().find('a.module-phones-link').each((_, el) => {
      const href = $(el).attr('href');
      if (href) {
        phones.push({
          name: $(el).text().trim(),
          slug: href.replace('.php', ''),
          imageUrl: $(el).find('img').attr('src'),
          detail_url: `/${href.replace('.php', '')}`,
        });
      }
    });

    return phones;
  }

  async getTopByInterest(): Promise<IPhoneListItem[]> {
    return this._parseStatsTable('By daily hits');
  }

  async getTopByFans(): Promise<IPhoneListItem[]> {
    return this._parseStatsTable('By total favorites');
  }

  // The results page is behind a bot check, so filter the device list that
  // GSMArena's own search box downloads, the same way the box does.
  async search(query: string): Promise<ISearchResult[]> {
    let words = query.toLowerCase().split(/\s+/).filter(Boolean);
    // Every device in the list is tagged "5G", and many 5G phones don't say it in
    // their name, so "5g" means: leave out the models named 4G.
    const wants5g = words.length > 1 && words.includes('5g');
    if (wants5g) words = words.filter((word) => word !== '5g');
    if (words.length === 0) return [];

    const { makers, devices } = await getDeviceList();

    const phrase = words.join(' ');
    const rank = ([makerId, , name]: TDevice): number => {
      const full = `${makers[makerId]} ${name}`.toLowerCase().replace(/ 5g$/, '');
      const short = name.toLowerCase().replace(/ 5g$/, '');
      if (full === phrase || short === phrase) return 0;
      return full.startsWith(`${phrase} `) || short.startsWith(`${phrase} `) ? 1 : 2;
    };

    return devices
      .filter(([makerId, , name, keywords, , displayName]) => {
        // The leading "5G Notch PHC" style tags are filter flags, not part of the name.
        const tokens = tokenize(`${makers[makerId]} ${name} ${displayName || ''} ${keywords.replace(/^5G Notch PHC/, '')}`);
        if (wants5g && /\b4g\b/i.test(name)) return false;
        return words.every((word) => tokens.some((token) => matchesToken(token, word)));
      })
      // Exact model first, then names that start with the query, then the rest.
      .sort((a, b) => rank(a) - rank(b))
      .map(([makerId, id, name, , image, displayName]) => {
        const slug = `${`${makers[makerId]} ${name}`.toLowerCase().replace(/\s+|-|\/|\./g, '_')}-${id}`;
        return {
          name: `${makers[makerId]} ${displayName || name}`,
          slug,
          imageUrl: `https://fdn2.gsmarena.com/vv/bigpic/${image}`,
          detail_url: `/${slug}`,
        };
      });
  }

}