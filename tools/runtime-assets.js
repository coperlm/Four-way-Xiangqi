/**
 * 网页运行时真正需要的文件清单（仓库根的相对路径）。
 * server.js 与 stage-site.js 共用。
 * assets/images 是 README 截图，assets/*.jpg 约 1.2MB，都不在内。
 */
module.exports = {
  FILES: ['index.html', 'manifest.json', 'package.json', 'service-worker.js'],
  DIRS: ['js', 'styles', 'vendor', 'assets/icons', 'assets/board', 'assets/fonts']
};
