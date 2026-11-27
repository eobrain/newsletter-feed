import './ui/styles.css';
import { NewsletterAppView } from './ui/appView';

const appRoot = document.querySelector<HTMLElement>('#app');
if (!appRoot) {
  throw new Error('Missing #app mount element');
}

const app = new NewsletterAppView(appRoot);
app.mount();
