// 讓 content.js 一載入就知道自己是跑在擴充功能裡（manifest 把這支排在它前面，
// 同一個 MAIN world）。iOS app 與 userscript 都沒有這支。
//
// 為什麼不用「問 bridge 有沒有回應」來判斷：那要等，而等不到的時候分不出是「不在
// 擴充功能裡」還是「擴充功能剛重載、橋還沒接上」。前者該用 localStorage，後者用了
// 就會把設定寫到錯的地方，下次開頁變回預設值。
window.__echoloopExt = true;
