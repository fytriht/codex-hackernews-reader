export const defaultPrompt = '请阅读 {article_url} 和 {discussion_url}，用简体中文总结原文与 Hacker News 讨论。区分原文结论和评论者观点，附上关键来源链接，并说明哪些来源无法读取。提到 Hacker News 时使用全称。';
export const maxPromptLength = 6_000;

const articleTokens = ['{article_url}', '{帖子链接}'];
const discussionTokens = ['{discussion_url}', '{评论链接}'];

export function isSummaryPrompt(value) {
  return typeof value === 'string' && value.length <= maxPromptLength &&
    articleTokens.some((token) => value.includes(token)) && discussionTokens.some((token) => value.includes(token));
}

export function renderSummaryPrompt(prompt, story) {
  return prompt.replace(/\{(?:article_url|discussion_url|帖子链接|评论链接)\}/g, (variable) => (
    articleTokens.includes(variable) ? story.url : story.discussion_url
  ));
}
