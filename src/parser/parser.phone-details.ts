import { IPhoneDetails } from "../types";
import * as cheerio from 'cheerio';
import { baseUrl } from "../config";
import { TSpecCategory } from "../types";
import { getHtml } from "./parser.service";

export async function getPhoneDetails(slug: string): Promise<IPhoneDetails> {
    const html = await getHtml(`${baseUrl}/${slug}.php`);
    const $ = cheerio.load(html);

    // The title no longer links to the brand, so fall back to its first word.
    const title = $('h1.specs-phone-name-title').text().trim();
    const brand = $('h1.specs-phone-name-title a').text().trim() || title.split(' ')[0];
    const model = title.startsWith(`${brand} `) ? title.slice(brand.length).trim() : title;
    const imageUrl = $('.specs-photo-main a img').attr('src');

    const release_date = $('span[data-spec="released-hl"]').text().trim();
    const dimensions = $('span[data-spec="body-hl"]').text().trim();
    const os = $('span[data-spec="os-hl"]').text().trim();
    const storage = $('span[data-spec="storage-hl"]').text().trim();

    const specifications: Record<string, TSpecCategory> = {};

    $('#specs-list table').each((_, table) => {
      const categoryName = $(table).find('th').text().trim();
      if (!categoryName) return;

      const categorySpecs: TSpecCategory = {};
      const additionalFeatures: string[] = [];

      $(table).find('tr').each((_, row) => {
        const title = $(row).find('td.ttl').text().trim();
        const cell = $(row).find('td.nfo');
        cell.find('br').replaceWith('\n');
        // Plain text: no tags or entities, and no blank lines.
        const value = cell.text().replace(/\s*\n\s*/g, '\n').trim();

        if (title && title !== '\u00a0') {
          categorySpecs[title] = value;
        } else if (value) {
          additionalFeatures.push(value);
        }
      });

      if (additionalFeatures.length > 0) {
        categorySpecs['Features'] = additionalFeatures.join('\n');
      }

      if (Object.keys(categorySpecs).length > 0) {
        specifications[categoryName] = categorySpecs;
      }
    });

    return { brand, model, imageUrl, release_date, dimensions, os, storage, specifications };
}
