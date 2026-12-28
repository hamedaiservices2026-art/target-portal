import { render } from 'preact';
import { App } from './app';
import { watchErrors } from './errorReport';
import '@fontsource-variable/nunito/wght.css';
import '@fontsource/poppins/latin-700.css';
import './styles.css';

watchErrors();
render(<App />, document.getElementById('app')!);
