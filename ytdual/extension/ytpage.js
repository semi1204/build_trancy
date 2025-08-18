


const YTDUAL_PAGE_REQ = "ytdual-get-page-data";
const YTDUAL_PAGE_RES = "ytdual-page-data";


function inferVideoId() {
  // TODO: location.search 의 v 파라미터. watch 페이지만 다루므로
  throw new Error("not implemented");
}

function readPlayerResponse(videoId) {
  // TODO: window.ytInitialPlayerResponse 를 읽고
  throw new Error("not implemented");
}

async function runtimeTracks(videoId) {
  // TODO: #movie_player 를 찾아 getAudioTrack().captionTracks 를 읽는다.
  throw new Error("not implemented");
}

async function collectPageData() {
  // TODO: inferVideoId → runtimeTracks → readPlayerResponse 를 모아
  throw new Error("not implemented");
}

function installBridge() {
  // TODO: YTDUAL_PAGE_REQ 리스너를 달고, collectPageData() 결과를
  // TODO: 이 파일 맨 아래에서 installBridge() 를 한 번 호출한다.
  throw new Error("not implemented");
}
