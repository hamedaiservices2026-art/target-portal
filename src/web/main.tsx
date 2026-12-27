import { render } from 'preact';
import { App } from './app';
import { watchErrors } from './errorReport';
import './styles.css';

watchErrors();
render(<App />, document.getElementById('app')!);
