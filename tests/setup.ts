import { installDomStubs } from './helpers/dom-stub';

// Node 测试环境补齐浏览器桩(OffscreenCanvas / ImageData)
installDomStubs();
