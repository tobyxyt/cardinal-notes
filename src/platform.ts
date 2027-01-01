import { Capacitor } from '@capacitor/core'

// Let the first tap focus iPad forms so WebKit receives the actual input gesture.
// Canvas text editing keeps its own synchronous focus in editor/textInput.ts.
export const nativeIos = Capacitor.getPlatform() === 'ios'
